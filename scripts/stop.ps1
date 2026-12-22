# 优雅停止 supervise.ps1 守护进程
#
# 首选机制是 .stop 哨兵：守护进程在下一轮循环（≤60 秒）自行收尾——
#   停止 runner → 停止防休眠守卫 → 复位窗口层叠 → 删除哨兵并退出。
# 超过等待时间仍未退出时（或显式 -Force），才按 PID 强制结束。
#
# 用法：
#   pwsh -NoProfile -File stop.ps1 -Workdir <运行数据目录>
#   pwsh -NoProfile -File stop.ps1 -Workdir <运行数据目录> -Force     # 立即强杀，不等优雅收尾
param(
  [string]$Workdir = $(if ($env:ZHS_WORKDIR) { $env:ZHS_WORKDIR } else { Join-Path (Get-Location) '.zhs' }),
  [string]$Profile = $(if ($env:ZHS_PROFILE) { $env:ZHS_PROFILE } else { Join-Path $env:USERPROFILE '.zhs-automation\edge-profile' }),
  [switch]$Force,
  [int]$TimeoutSec = 120
)

$ErrorActionPreference = 'Continue'
$rawWorkdir = $Workdir
$Workdir = [System.IO.Path]::GetFullPath($Workdir).TrimEnd('\', '/')
$stopFile = Join-Path $Workdir '.stop'
$pidFile = Join-Path $Workdir '.supervisor.pid'
$runnerLockFile = Join-Path $Workdir '.runner.lock'

if (-not (Test-Path $Workdir)) { "运行数据目录不存在：$Workdir（没有需要停止的实例）"; exit 0 }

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

function Get-SavedPid([string]$path) {
  $val = 0
  if (Test-Path $path) {
    $raw = (Get-Content $path -Raw -ErrorAction SilentlyContinue)
    if ($raw) { [void][int]::TryParse($raw.Trim(), [ref]$val) }
  }
  return $val
}

function Get-RunnerLockPid {
  if (-not (Test-Path $runnerLockFile)) { return 0 }
  try {
    $obj = Get-Content $runnerLockFile -Raw -ErrorAction Stop | ConvertFrom-Json
    if ($obj -and $obj.pid) { return [int]$obj.pid }
  } catch { }
  return 0
}

$savedSupPid = Get-SavedPid $pidFile

function Get-SupervisorProc {
  $curSaved = Get-SavedPid $pidFile
  try {
    $all = Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe'" -ErrorAction Stop
  } catch {
    Write-Warning "CIM 查询失败：$($_.Exception.Message)"
    return ,@()
  }
  return ,@($all | Where-Object {
    if ($_.ProcessId -eq $PID) { return $false }              # 排除 stop.ps1 自己
    if ($_.CommandLine -notlike '*supervise.ps1*') { return $false }
    if ($curSaved -gt 0 -and $_.ProcessId -eq $curSaved) { return $true }
    return (Test-WorkdirMatch $_.CommandLine)
  })
}

# 1) 写哨兵
New-Item -ItemType File -Force -Path $stopFile | Out-Null
"已写入 .stop 哨兵：$stopFile"

# 2) 等待优雅退出
$sup = @(Get-SupervisorProc)
$supPids = @()
if ($savedSupPid -gt 0) { $supPids += $savedSupPid }
foreach ($p in $sup) { if ($supPids -notcontains $p.ProcessId) { $supPids += $p.ProcessId } }
if (-not $sup) { "未发现正在运行的守护进程（可能已经退出）。" }

if (-not $Force -and $sup) {
  "等待守护进程收尾（最多 $TimeoutSec 秒）..."
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 3
    if (-not @(Get-SupervisorProc)) { break }
  }
}

# 3) 仍未退出则强杀
$sup = @(Get-SupervisorProc)
if ($sup) {
  "守护进程未自行退出（或指定了 -Force），强制结束："
  foreach ($p in $sup) {
    "  PID $($p.ProcessId)"
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
  }
} else {
  "守护进程已优雅退出。"
}

# 4) 兜底清理：仅匹配当前 $Workdir（或其已记录 PID），绝不误杀其它并发工作目录的实例
try {
  $shells = Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe'" -ErrorAction Stop
  $ka = @($shells | Where-Object {
    if ($_.ProcessId -eq $PID -or $_.CommandLine -notlike '*keepawake.ps1*') { return $false }
    if (Test-WorkdirMatch $_.CommandLine) { return $true }
    foreach ($sp in $supPids) {
      if ($_.CommandLine -match "(?:^|\s)-ParentPid\s+$sp(?:\s|$)") { return $true }
    }
    return $false
  })
} catch { $ka = @() }
if ($ka.Count) {
  "停止遗留的 keepawake 进程 $($ka.Count) 个"
  foreach ($p in $ka) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
}

$runnerLockPid = Get-RunnerLockPid
try {
  $nodes = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop
  $rn = @($nodes | Where-Object {
    if ($_.CommandLine -notlike '*runner.mjs*' -or $_.CommandLine -like '*subprocess-local*') { return $false }
    if ($runnerLockPid -gt 0 -and $_.ProcessId -eq $runnerLockPid) { return $true }
    return (Test-WorkdirMatch $_.CommandLine)
  })
} catch { $rn = @() }
if ($rn.Count) {
  "停止遗留的 runner 进程 $($rn.Count) 个（未完成的知识点会在下次运行时补跑）"
  foreach ($p in $rn) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
}

Remove-Item $stopFile -ErrorAction SilentlyContinue
Remove-Item $pidFile -ErrorAction SilentlyContinue

# 5) 复位窗口层叠（强杀路径下守护进程没机会做）
$topmost = Join-Path $PSScriptRoot 'windows-topmost.ps1'
if (Test-Path $topmost) {
  $pwshExe = Join-Path $env:ProgramFiles 'PowerShell\7\pwsh.exe'
  if (-not (Test-Path $pwshExe)) { $pwshExe = 'powershell.exe' }
  & $pwshExe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $topmost -Mode normal -Profile $Profile 2>&1 |
    ForEach-Object { "  $_" }
}

"已停止。提示：镜像 Edge 仍在运行且保留着智慧树登录态；确认不再使用后请手动关闭它。"
