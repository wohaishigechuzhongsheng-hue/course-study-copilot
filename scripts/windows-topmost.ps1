# 维护镜像 Edge 的窗口可见性
#
# 背景（本技能最关键的一条经验）：
#   智慧树的学习进度靠页面内的心跳上报。只要页面被判定为 hidden（窗口被完全遮挡/最小化），
#   Chrome 会把心跳定时器节流到分钟级甚至更久，结果是——**视频在正常播放，但平台不记账**，
#   知识点进度停在 2%/0%。实测单个 flag（CalculateNativeWinOcclusion）不足以规避，
#   必须让窗口真正处于「不被遮挡」状态。
#
# 用法：
#   powershell -File windows-topmost.ps1                  # 置顶并把 4 个窗口排到左上角（推荐）
#   powershell -File windows-topmost.ps1 -Mode normal     # 取消置顶、恢复普通层叠
#   powershell -File windows-topmost.ps1 -Width 364 -Height 212
param(
  [ValidateSet('topmost', 'normal')][string]$Mode = 'topmost',
  [int]$Width = 364,
  [int]$Height = 212,
  [string]$Profile = $(if ($env:ZHS_PROFILE) { $env:ZHS_PROFILE } else { Join-Path $env:USERPROFILE '.zhs-automation\edge-profile' })
)

Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class ZshWin {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  public static List<IntPtr> Find(uint[] pids) {
    var found = new List<IntPtr>(); var set = new HashSet<uint>(pids);
    EnumWindows((h, l) => { uint pid; GetWindowThreadProcessId(h, out pid); if (set.Contains(pid)) found.Add(h); return true; }, IntPtr.Zero);
    return found;
  }
  public static string Cls(IntPtr h) { var sb = new StringBuilder(256); GetClassName(h, sb, 256); return sb.ToString(); }
  public static string Txt(IntPtr h) { var sb = new StringBuilder(256); GetWindowText(h, sb, 256); return sb.ToString(); }
}
"@

# 精确匹配 --user-data-dir=<Profile>，而不是只比目录名的模糊子串：
#   ① 目录名里若含通配符（* ? [ ]）会让 -like 误匹配到别的实例；
#   ② 名字可能是另一个路径的前缀（...\edge-profile 与 ...\edge-profile-2）。
$profileFull = $Profile.TrimEnd('\')
$profileEsc = [System.Management.Automation.WildcardPattern]::Escape($profileFull)
$allEdge = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue
$pids = @($allEdge | Where-Object {
  $cl = $_.CommandLine
  if (-not $cl) { return $false }
  if ($cl -like ('*--user-data-dir="' + $profileEsc + '"*')) { return $true }   # 引号形式（launch-edge.ps1 用的就是这种）
  if ($cl -like ('*--user-data-dir=' + $profileEsc + ' *')) { return $true }    # 裸路径 + 后接其它参数
  if ($cl -like ('*--user-data-dir=' + $profileEsc)) { return $true }           # 裸路径结尾
  return $false
}).ProcessId
if (-not $pids) { Write-Error "未找到使用 profile '$profileFull' 的 Edge 进程"; exit 1 }

$real = @(); $helpers = @()
foreach ($h in [ZshWin]::Find([uint32[]]$pids)) {
  $cls = [ZshWin]::Cls($h); $txt = [ZshWin]::Txt($h)
  if ($cls -eq 'Chrome_WidgetWin_1' -and $txt.Length -gt 0) { $real += ,@{ h = $h; t = $txt } } else { $helpers += $h }
}

if ($Mode -eq 'normal') {
  foreach ($w in $real) { [void][ZshWin]::SetWindowPos($w.h, [IntPtr](-2), 0, 0, 0, 0, 0x0002 -bor 0x0001) }  # HWND_NOTOPMOST | NOMOVE | NOSIZE
  "已取消置顶窗口数: $($real.Count)"
  exit 0
}

$i = 0
foreach ($w in $real) {
  if ([ZshWin]::IsIconic($w.h)) { [void][ZshWin]::ShowWindow($w.h, 9) }   # SW_RESTORE
  $x = 6 + ($i % 2) * ($Width + 8)
  $y = 6 + [math]::Floor($i / 2) * ($Height + 34)
  [void][ZshWin]::SetWindowPos($w.h, [IntPtr](-1), $x, $y, $Width, $Height, 0x0040 -bor 0x0010)  # HWND_TOPMOST | SHOWWINDOW | NOACTIVATE
  $i += 1
}
# 之前若被误显示的内部辅助窗口（Chrome_WidgetWin_0 / IME / crashpad 等）恢复隐藏
foreach ($h in $helpers) { [void][ZshWin]::ShowWindow($h, 0) }
"已置顶并排布浏览器窗口数: $($real.Count)（辅助窗口 $($helpers.Count) 个已隐藏）"
