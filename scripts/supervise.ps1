# 守护进程：保证 ① 镜像 Edge 存活 ② 窗口保持可见 ③ runner 存活 ④ 防休眠守卫存活
#
# 为什么需要守护：
#   - 上层 Agent/终端会话休眠时，会话内的后台任务会被系统回收；即使脱离会话启动，
#     实测 Ctrl+C / 进程组信号也会打断 runner（日志里出现 ^C 即为此）
#   - Edge 关闭最后一个页面会整体退出，导致 CDP 断连
#   - 窗口一旦被遮挡，进度就不计分，需要周期性重新置顶
#   - 系统一旦睡眠，视频停播、进度停记（历史上整轮任务被睡眠打断过）
#
# 用法：
#   pwsh -NoProfile -File supervise.ps1 -Workdir <运行数据目录> [-Workers 4] [-Port 9222] [-Profile <目录>]
#
# 停止（二选一）：
#   pwsh -NoProfile -File stop.ps1 -Workdir <运行数据目录>   # 推荐：优雅收尾
#   在 <运行数据目录> 下新建文件 .stop                       # 下一轮循环生效（≤60 秒）
#
# 自动退出：连续 MaxIdleRounds 轮（默认 3）发现 runner 已跑完且队列为空，自动收尾退出
#           （停止防休眠守卫 + 复位窗口层叠），不会为了空队列永远空转。
#
# 环境变量：ZHS_WORKDIR / ZHS_PROFILE / ZHS_PORT / WORKERS / TARGET_FRACTION / KP_BUDGET_MIN
#           POLL_MS / DRY_RUN / RESET_ATTENTION / ZHS_WS_FALLBACK 会被原样透传给 runner
param(
  [string]$Workdir = $(if ($env:ZHS_WORKDIR) { $env:ZHS_WORKDIR } else { Join-Path (Get-Location) '.zhs' }),
  # v2：用户已授权单账号同 profile 多标签并发；默认 4 路，上限 8 路
  [int]$Workers = $(if ($env:WORKERS) { [int]$env:WORKERS } else { 4 }),
  [int]$Port = $(if ($env:ZHS_PORT) { [int]$env:ZHS_PORT } else { 9222 }),
  [string]$Profile = $(if ($env:ZHS_PROFILE) { $env:ZHS_PROFILE } else { Join-Path $env:USERPROFILE '.zhs-automation\edge-profile' }),
  [double]$TargetFraction = $(if ($env:TARGET_FRACTION) { [double]$env:TARGET_FRACTION } else { 0.97 }),
  [int]$KpBudgetMin = $(if ($env:KP_BUDGET_MIN) { [int]$env:KP_BUDGET_MIN } else { 45 }),
  [int]$MaxIdleRounds = 3
)

if ($Workers -lt 1 -or $Workers -gt 8) {
  Write-Error "Workers=$Workers 非法：v2 允许 1–8 路（默认 4）"
  exit 2
}

$ErrorActionPreference = 'Continue'
$skillDir = Split-Path $PSScriptRoot -Parent
$rawWorkdir = $Workdir
$Workdir = [System.IO.Path]::GetFullPath($Workdir).TrimEnd('\', '/')

$log = Join-Path $Workdir 'supervisor.log'
$consoleLog = Join-Path $Workdir 'supervisor-console.log'
$heartbeat = Join-Path $Workdir '.heartbeat'
$idleFile = Join-Path $Workdir '.idle'
$stopFile = Join-Path $Workdir '.stop'
$pidFile = Join-Path $Workdir '.supervisor.pid'
$runnerLockFile = Join-Path $Workdir '.runner.lock'
New-Item -ItemType Directory -Force -Path $Workdir | Out-Null

function Write-SupLog([string]$msg) {
  "[{0}] {1}" -f (Get-Date).ToString('s'), $msg | Add-Content -Encoding UTF8 $log
}

# 参数值立即写入本进程环境，供子脚本继承（WMI 子进程不继承，故 Start-Runner 里还会显式再 set 一遍）
$env:ZHS_WORKDIR = $Workdir
$env:ZHS_PROFILE = $Profile
$env:ZHS_PORT = "$Port"
$env:WORKERS = "$Workers"
$env:TARGET_FRACTION = "$TargetFraction"
$env:KP_BUDGET_MIN = "$KpBudgetMin"

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) { Write-SupLog '未找到 node，无法启动 runner（请先安装 Node.js >= 22）'; exit 1 }
$node = $nodeCmd.Source

# ---------- 基础工具 ----------

# 单引号包裹 + 内部单引号翻倍：安全地把任意字符串嵌进 PowerShell 命令
function Quote-Arg([string]$s) { return "'" + ($s -replace "'", "''") + "'" }

$script:PwshExe = $null
# 子脚本一律用 PowerShell 7 全路径调用；找不到才回退 5.1（此时须保持 5.1 兼容）
function Get-PwshExe {
  if ($script:PwshExe) { return $script:PwshExe }
  $candidates = @(
    (Join-Path $env:ProgramFiles 'PowerShell\7\pwsh.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'PowerShell\7\pwsh.exe')
  )
  $found = $candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
  if ($found) { $script:PwshExe = $found; return $found }
  $cmd = Get-Command pwsh -ErrorAction SilentlyContinue
  if ($cmd) { $script:PwshExe = $cmd.Source; return $cmd.Source }
  $fallback = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  Write-SupLog "警告：未找到 PowerShell 7，回退 $fallback（子脚本须保持 5.1 兼容）"
  $script:PwshExe = $fallback
  return $fallback
}

function Get-CdpInfo([int]$p) {
  try { return Invoke-RestMethod "http://127.0.0.1:$p/json/version" -TimeoutSec 6 } catch { return $null }
}

# 不能只看"端口有应答"：9222 可能被用户自己的浏览器或别的 CDP 实例占用，
# 那样 runner 会去接管一个不属于本技能的浏览器。这里校验对端身份（与 launch-edge.ps1 同一思路）。
# 注意：这里比 launch-edge.ps1 宽松一点——只要求"是 Edge 且有调试接口"，
# 不要求当前页面必须是智慧树，避免我们的窗口停在别的页面时被误判成"被占用"而反复重拉。
function Test-Cdp([int]$p) {
  $info = Get-CdpInfo $p
  if (-not $info) { return $false }
  if ("$($info.Browser)" -notmatch 'Edg/') {
    Write-SupLog ("警告：CDP 端口 {0} 被非 Edge 实例占用（Browser={1}），本轮不接管；请改用 -Port" -f $p, $info.Browser)
    return $false
  }
  try { Invoke-RestMethod "http://127.0.0.1:$p/json/list" -TimeoutSec 6 | Out-Null; return $true } catch { return $false }
}

# ---------- 进程探测 ----------
# 约定：返回 $null = 查询失败（本轮的判断不可信，应跳过）；返回空数组 = 查询成功且确实没有进程。
# 二者处置完全不同，绝不能混为一谈——WMI 抖动时误判"runner 不存在"会导致进程不断堆积。

function Test-WorkdirMatch([string]$cmdLine) {
  if (-not $cmdLine) { return $false }
  $normCmd = $cmdLine -replace '/', '\'
  foreach ($cand in @($Workdir, ($rawWorkdir.TrimEnd('\', '/') -replace '/', '\'))) {
    if (-not $cand) { continue }
    $pat = [regex]::Escape($cand) + '(?=$|["''\s])'
    if ($normCmd -imatch $pat) { return $true }
  }
  return $false
}

function Get-RunnerLockPid {
  if (-not (Test-Path $runnerLockFile)) { return 0 }
  try {
    $obj = Get-Content $runnerLockFile -Raw -ErrorAction Stop | ConvertFrom-Json
    if ($obj -and $obj.pid) { return [int]$obj.pid }
  } catch { }
  return 0
}

function Get-NodeProcs {
  try { return ,@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop) }
  catch { Write-SupLog ("CIM 查询 node 进程失败：{0}" -f $_.Exception.Message); return $null }
}

function Get-RunnerProc {
  $all = Get-NodeProcs
  if ($null -eq $all) { return $null }
  $lockPid = Get-RunnerLockPid
  return ,@($all | Where-Object {
    if ($_.CommandLine -notlike '*runner.mjs*' -or $_.CommandLine -like '*subprocess-local*') { return $false }
    if ($lockPid -gt 0 -and $_.ProcessId -eq $lockPid) { return $true }
    return (Test-WorkdirMatch $_.CommandLine)
  })
}

function Get-KeepawakeProc {
  try {
    $all = Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe'" -ErrorAction Stop
  } catch {
    Write-SupLog ("CIM 查询 keepawake 进程失败：{0}" -f $_.Exception.Message)
    return $null
  }
  return ,@($all | Where-Object {
    if ($_.CommandLine -notlike '*keepawake.ps1*') { return $false }
    if ($_.CommandLine -match "(?:^|\s)-ParentPid\s+$PID(?:\s|$)") { return $true }
    return (Test-WorkdirMatch $_.CommandLine)
  })
}

# ---------- 启动子进程 ----------

function Start-Runner {
  # .idle 只能由"本轮"的 runner 重新写出；启动前先清掉，避免旧哨兵骗出假空闲
  Remove-Item $idleFile -ErrorAction SilentlyContinue
  $pwshExe = Get-PwshExe

  # WMI 创建的子进程**不继承用户会话环境**，所以每个相关变量都必须在启动命令里显式赋值，
  # 否则 TARGET_FRACTION / KP_BUDGET_MIN / ZHS_PROFILE / DRY_RUN 等会静默回落默认值。
  $sets = @(
    "`$env:ZHS_WORKDIR=$(Quote-Arg $Workdir)"
    "`$env:ZHS_PROFILE=$(Quote-Arg $Profile)"
    "`$env:ZHS_PORT=$Port"
    "`$env:WORKERS=$Workers"
    "`$env:TARGET_FRACTION=$TargetFraction"
    "`$env:KP_BUDGET_MIN=$KpBudgetMin"
  )
  foreach ($name in @('POLL_MS', 'DRY_RUN', 'RESET_ATTENTION', 'ZHS_WS_FALLBACK')) {
    $v = [Environment]::GetEnvironmentVariable($name)
    if ($v) { $sets += "`$env:$name=$(Quote-Arg $v)" }
  }

  $runner = Join-Path $skillDir 'scripts\runner.mjs'
  # 用 -EncodedCommand(base64/UTF-16LE) 传命令：彻底绕开 cmd 的引号与代码页问题
  # 显式传 --workdir 以便多实例并存时按工作目录精确识别该 runner 进程
  $inner = ($sets -join '; ') + '; & ' + (Quote-Arg $node) + ' ' + (Quote-Arg $runner) + ' --workdir ' + (Quote-Arg $Workdir)
  $b64 = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($inner))

  $cmd = 'cmd.exe /c ""' + $pwshExe + '" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + $b64 +
         ' >> "' + (Join-Path $Workdir 'runner-console.log') + '" 2>&1"'
  try {
    $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd } -ErrorAction Stop
  } catch {
    Write-SupLog ("启动 runner 失败：{0}" -f $_.Exception.Message)
    return
  }
  Write-SupLog ("启动 runner: ReturnValue={0} PID={1} workers={2} targetFraction={3} kpBudgetMin={4}" -f `
    $r.ReturnValue, $r.ProcessId, $Workers, $TargetFraction, $KpBudgetMin)
}

function Start-Keepawake {
  $script = Join-Path $PSScriptRoot 'keepawake.ps1'
  if (-not (Test-Path $script)) { Write-SupLog '未找到 keepawake.ps1，本轮跳过防休眠守卫'; return }
  $pwshExe = Get-PwshExe
  # 传 -ParentPid：守护进程若意外消失，守卫会自行结束，避免没人看管时永久阻止系统睡眠
  $cmd = 'cmd.exe /c ""' + $pwshExe + '" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $script +
         '" -Workdir "' + $Workdir + '" -ParentPid ' + $PID +
         ' >> "' + (Join-Path $Workdir 'keepawake-console.log') + '" 2>&1"'
  try {
    $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd } -ErrorAction Stop
  } catch {
    Write-SupLog ("启动 keepawake 失败：{0}" -f $_.Exception.Message)
    return
  }
  Write-SupLog ("启动 keepawake: ReturnValue={0} PID={1}（parentPid={2}）" -f $r.ReturnValue, $r.ProcessId, $PID)
}

function Stop-Keepawake {
  $procs = Get-KeepawakeProc
  if ($null -eq $procs) { return }
  foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
  if (@($procs).Count) { Write-SupLog ("已停止 keepawake 进程 {0} 个" -f @($procs).Count) }
}

# 调用同目录子脚本：输出进 supervisor-console.log，退出码记入 supervisor.log
# （旧版用 *> $null 吞掉一切，导致"窗口置顶失败"这种致命问题静默无感）
function Invoke-SubScript([string]$name, [string[]]$argList) {
  $path = Join-Path $PSScriptRoot $name
  if (-not (Test-Path $path)) { Write-SupLog ("未找到子脚本 {0}，跳过" -f $name); return 1 }
  $pwshExe = Get-PwshExe
  $all = @('-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $path) + $argList
  $out = & $pwshExe @all 2>&1
  $code = $LASTEXITCODE
  if ($out) { $out | Add-Content -Encoding UTF8 $consoleLog }
  if ($code -ne 0) { Write-SupLog ("{0} 退出码 {1}（输出见 supervisor-console.log）" -f $name, $code) }
  return $code
}

# ---------- 收尾 ----------

function Stop-Gracefully([string]$reason, [switch]$StopRunner) {
  Write-SupLog ("收尾退出：{0}" -f $reason)
  if ($StopRunner) {
    $rp = Get-RunnerProc
    if ($rp) {
      foreach ($p in $rp) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
      Write-SupLog ("已停止 runner 进程 {0} 个（未完成的知识点留待下次运行）" -f @($rp).Count)
    }
  }
  Stop-Keepawake
  # 复位窗口层叠，别把用户的桌面一直压在置顶窗口下面
  Invoke-SubScript 'windows-topmost.ps1' @('-Mode', 'normal', '-Profile', $Profile) | Out-Null
  Remove-Item $stopFile -ErrorAction SilentlyContinue
  Remove-Item $pidFile -ErrorAction SilentlyContinue
  Write-SupLog '=== supervisor 已退出 ==='
  exit 0
}

# ---------- 主循环 ----------

Set-Content -Path $pidFile -Value $PID -Encoding ASCII
Write-SupLog ("=== supervisor 启动 (pid={0} workdir={1} workers={2} port={3} profile={4} targetFraction={5} kpBudgetMin={6} maxIdleRounds={7}) ===" -f `
  $PID, $Workdir, $Workers, $Port, $Profile, $TargetFraction, $KpBudgetMin, $MaxIdleRounds)
if ($Workers -gt 1) {
  Write-SupLog ("注意：并发 {0} 路播放 —— 并发会同时占用多个播放窗口，须经用户明确授权" -f $Workers)
}
# 干净的启动语义：本轮必须真的跑一次 runner，不能继承上次遗留的 .idle 就判定"无事可做"
Remove-Item $idleFile -ErrorAction SilentlyContinue

Start-Sleep -Seconds 10
$loop = 0
$idleRounds = 0
while ($true) {
  $loop += 1

  if (Test-Path $stopFile) { Stop-Gracefully '检测到 .stop 哨兵文件' -StopRunner }

  if (-not (Test-Cdp $Port)) {
    Write-SupLog "CDP($Port) 不可达或身份不符 → 重新拉起镜像 Edge"
    Invoke-SubScript 'launch-edge.ps1' @('-Port', "$Port", '-Profile', $Profile) | Out-Null
    Start-Sleep -Seconds 15
  }

  # 每 5 分钟校正窗口可见性（进度能否计分取决于此）
  if ($loop % 5 -eq 1) {
    Invoke-SubScript 'windows-topmost.ps1' @('-Profile', $Profile) | Out-Null
    if (Test-Path $stopFile) { Stop-Gracefully '检测到 .stop 哨兵文件' -StopRunner }
  }

  # 防休眠守卫：与 runner 同等对待，缺失即拉起
  $ka = Get-KeepawakeProc
  if ($null -eq $ka) {
    Write-SupLog '本轮 CIM 查询失败，跳过 keepawake 存活判断'
  } elseif (-not $ka) {
    Write-SupLog 'keepawake 未运行 → 拉起防休眠守卫'
    Start-Keepawake
  }

  $proc = Get-RunnerProc
  $hbAge = if (Test-Path $heartbeat) { [int](((Get-Date) - (Get-Item $heartbeat).LastWriteTime).TotalSeconds) } else { 99999 }

  if ($null -eq $proc) {
    # 查询失败：本轮不判断、不重启，避免误判导致 runner 堆积
    Write-SupLog '本轮 CIM 查询失败，跳过 runner 存活判断（避免误判导致进程堆积）'
    $idleRounds = 0
  } elseif (-not $proc) {
    if (Test-Path $idleFile) {
      $idleRounds += 1
      Write-SupLog ("runner 已跑完且队列为空（连续第 {0}/{1} 轮）" -f $idleRounds, $MaxIdleRounds)
      if ($idleRounds -ge $MaxIdleRounds) {
        Stop-Gracefully ("连续 {0} 轮队列为空，判定任务完成" -f $idleRounds)
      }
    } else {
      $idleRounds = 0
      Write-SupLog ("runner 不存在（心跳 {0}s 前），重启" -f $hbAge)
      Start-Runner
    }
  } else {
    $idleRounds = 0
    if ($hbAge -gt 600) {
      Write-SupLog ("runner 存在但心跳停了 {0}s，强制重启" -f $hbAge)
      foreach ($p in $proc) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
      Start-Sleep -Seconds 5
      Start-Runner
    }
  }

  Start-Sleep -Seconds 60
}
