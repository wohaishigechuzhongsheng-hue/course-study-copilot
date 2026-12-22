# 启动「镜像 Edge」实例：独立 profile + CDP 调试端口
#
# 为什么必须独立 profile：
#   Edge 153（Chromium 136+）起，用**默认用户目录**启动时会直接忽略 --remote-debugging-port，
#   CDP 永远连不上。所以必须指定一个独立的 --user-data-dir。
#
# 为什么必须带 CalculateNativeWinOcclusion 等参数：
#   窗口被完全遮挡时 Chromium 会把页面判为 hidden，智慧树的进度心跳定时器被节流，
#   导致「视频正常播但进度不计分」。注意：实测该 flag 不足以完全避免，
#   仍需配合 windows-topmost.ps1 把窗口置顶（见 scripts/windows-topmost.ps1）。
param(
  [string]$Profile = $(if ($env:ZHS_PROFILE) { $env:ZHS_PROFILE } else { Join-Path $env:USERPROFILE '.zhs-automation\edge-profile' }),
  [int]$Port = $(if ($env:ZHS_PORT) { [int]$env:ZHS_PORT } else { 9222 }),
  [string]$StartUrl = 'about:blank'
)

$ErrorActionPreference = 'Continue'
$edgeCandidates = @(
  'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
  'C:\Program Files\Microsoft\Edge\Application\msedge.exe'
)
$edge = $edgeCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $edge) { Write-Error '未找到 msedge.exe'; exit 1 }

function Get-CdpInfo([int]$p) {
  try { return Invoke-RestMethod "http://127.0.0.1:$p/json/version" -TimeoutSec 5 } catch { return $null }
}

# 不能只看"端口有应答"：9222 可能被用户自己的浏览器或别的 CDP 实例占用，
# 那样 runner 会去接管一个不属于本技能的浏览器。这里校验对端身份。
function Test-Cdp([int]$p) {
  $info = Get-CdpInfo $p
  if (-not $info) { return $false }
  if ($info.Browser -notmatch 'Edg/') { return $false }        # 必须是 Edge
  try {
    $pages = Invoke-RestMethod "http://127.0.0.1:$p/json/list" -TimeoutSec 5
    $urls = ($pages | Where-Object { $_.type -eq 'page' } | ForEach-Object { $_.url }) -join ' '
    return ($urls -match 'zhihuishu|about:blank')
  } catch { return $false }
}

if (Test-Cdp $Port) { "镜像 Edge 已在运行（CDP $Port 可用），无需重启"; exit 0 }
if (Get-CdpInfo $Port) {
  Write-Warning "CDP $Port 已被其它浏览器或 CDP 实例占用（不是本技能的镜像实例）。"
  Write-Warning "请改用其它端口（-Port），或先关闭它 —— 否则 runner 会接管不属于本技能的浏览器。"
  exit 1
}

New-Item -ItemType Directory -Force -Path $Profile | Out-Null

$argLine = @(
  "--user-data-dir=`"$Profile`"",
  '--profile-directory=Default',
  "--remote-debugging-port=$Port",
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-sync',
  '--disable-features=CalculateNativeWinOcclusion,msEdgeStartupBoost',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--window-size=1280,860',
  "`"$StartUrl`""
) -join ' '
# 刻意**不加** --remote-allow-origins=*：该参数会关闭 CDP 的 Origin 校验，
# 使本机任意网页都能连上调试端口、接管保存着智慧树登录态的会话。
# 本技能的 CDP 客户端（Node 内置 WebSocket）不发送 Origin，不需要它。
# 若将来接入会带 Origin 的第三方 CDP 工具，应改用精确来源白名单，而不是恢复 '*'。

Start-Process -FilePath $edge -ArgumentList $argLine
for ($i = 0; $i -lt 20; $i++) {
  Start-Sleep -Seconds 2
  if (Test-Cdp $Port) { "镜像 Edge 已启动（CDP $Port）"; "profile: $Profile"; exit 0 }
}
Write-Error "启动后 CDP $Port 仍不可达，请检查 Edge 是否被安全策略拦截"
exit 1
