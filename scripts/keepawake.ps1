# 防休眠守卫：阻止系统睡眠与屏幕关闭，避免长时间视频播放被中断
#
# 为什么需要它：本技能的典型场景是数小时无人值守播放。系统一旦睡眠，
# 视频停播、进度停记（历史上就发生过整轮任务被睡眠/休眠打断）。
#
# 用法：pwsh -NoProfile -File keepawake.ps1 -Workdir <运行数据目录> [-ParentPid <守护进程 PID>]
#       通常不需要手工启动 —— supervise.ps1 会自动拉起并保活，
#       同时把自身 PID 作为 -ParentPid 传进来：守护进程一旦消失，守卫自行结束，
#       避免"没人看管却永久阻止系统睡眠"。
param(
  [string]$Workdir = $(if ($env:ZHS_WORKDIR) { $env:ZHS_WORKDIR } else { Join-Path (Get-Location) '.zhs' }),
  [int]$ParentPid = 0
)

Add-Type -Namespace Win32Guard -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'

# ES_CONTINUOUS(0x80000000) | ES_SYSTEM_REQUIRED(1) | ES_DISPLAY_REQUIRED(2) = 2147483651
# 坑：不能写 0x80000000 字面量——PowerShell 会把它当作 Int32 负数，
# 导致 [uint32] 转换抛错，守卫会"看似启动了但其实没有生效"。
$flags = [uint32]2147483651

New-Item -ItemType Directory -Force -Path $Workdir | Out-Null
$logFile = Join-Path $Workdir 'keepawake.log'
"[{0}] keep-awake started (flags={1} parentPid={2})" -f (Get-Date).ToString('s'), $flags, $ParentPid | Add-Content -Encoding UTF8 $logFile

$tick = 0
while ($true) {
  # 看门狗：守护进程不在了就自行收工，别让系统永远睡不着
  if ($ParentPid -gt 0 -and -not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) {
    "[{0}] parent process {1} 已退出，keep-awake 自行结束" -f (Get-Date).ToString('s'), $ParentPid | Add-Content -Encoding UTF8 $logFile
    exit 0
  }
  $r = [Win32Guard.Power]::SetThreadExecutionState($flags)
  $tick += 1
  if ($tick % 10 -eq 0) {
    "[{0}] heartbeat tick={1} lastReturn={2}" -f (Get-Date).ToString('s'), $tick, $r | Add-Content -Encoding UTF8 $logFile
  }
  Start-Sleep -Seconds 60
}
