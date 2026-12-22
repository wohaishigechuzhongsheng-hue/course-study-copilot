# 列出镜像 Edge 的所有顶层窗口（含可见性/类名/标题），用于精确挑选真正的浏览器窗口
#
# 用法：pwsh -NoProfile -File list-windows.ps1 [-Profile <镜像 profile 目录>]
#       profile 默认取 $env:ZHS_PROFILE，否则 %USERPROFILE%\.zhs-automation\edge-profile
#       （旧版写死 .edge-cdp，在文档默认 profile 下永远输出空表，反而误导排障）
param(
  [string]$Profile = $(if ($env:ZHS_PROFILE) { $env:ZHS_PROFILE } else { Join-Path $env:USERPROFILE '.zhs-automation\edge-profile' })
)
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class WinInfo {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  public struct RECT { public int L, T, R, B; }
  public static List<IntPtr> Find(uint[] pids) {
    var found = new List<IntPtr>();
    var set = new HashSet<uint>(pids);
    EnumWindows((h, l) => { uint pid; GetWindowThreadProcessId(h, out pid); if (set.Contains(pid)) found.Add(h); return true; }, IntPtr.Zero);
    return found;
  }
  public static string Cls(IntPtr h) { var sb = new StringBuilder(256); GetClassName(h, sb, 256); return sb.ToString(); }
  public static string Txt(IntPtr h) { var sb = new StringBuilder(256); GetWindowText(h, sb, 256); return sb.ToString(); }
}
"@

# 精确匹配 --user-data-dir=<Profile>（引号或裸路径两种写法），不再用名字模糊匹配
$profileFull = $Profile.TrimEnd('\')
$profileEsc = [System.Management.Automation.WildcardPattern]::Escape($profileFull)
$allEdge = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue
$pids = @($allEdge | Where-Object {
  $cl = $_.CommandLine
  if (-not $cl) { return $false }
  if ($cl -like ('*--user-data-dir="' + $profileEsc + '"*')) { return $true }
  if ($cl -like ('*--user-data-dir=' + $profileEsc + ' *')) { return $true }
  if ($cl -like ('*--user-data-dir=' + $profileEsc)) { return $true }
  return $false
}).ProcessId
if (-not $pids) { Write-Warning "未找到使用 profile '$profileFull' 的 Edge 进程"; exit 0 }

$rows = foreach ($h in [WinInfo]::Find([uint32[]]$pids)) {
  $r = New-Object WinInfo+RECT
  [void][WinInfo]::GetWindowRect($h, [ref]$r)
  [pscustomobject]@{
    hwnd    = $h
    visible = [WinInfo]::IsWindowVisible($h)
    iconic  = [WinInfo]::IsIconic($h)
    cls     = [WinInfo]::Cls($h)
    size    = "{0}x{1}" -f ($r.R - $r.L), ($r.B - $r.T)
    pos     = "{0},{1}" -f $r.L, $r.T
    title   = [WinInfo]::Txt($h)
  }
}
$rows | Sort-Object -Property @{Expression='visible';Descending=$true}, cls | Format-Table -AutoSize | Out-String -Width 220
