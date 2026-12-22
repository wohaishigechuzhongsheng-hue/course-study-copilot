<#
.SYNOPSIS
  将开发仓库中的干净 Skill 载荷同步到本机 Agent Skills 目录。

.DESCRIPTION
  仅复制技能本体（SKILL.md、LICENSE、README.md、config/、evals/、references/、scripts/ 等），
  自动排除 .git、.gitignore、本地运行时目录（work*、.zhs、mooc-work、review、edge-profile）、
  敏感状态文件（courses.json、settings.json、question-bank.json、*.log、*.jsonl、.env*）
  以及本同步脚本自身（scripts/sync-to-local.ps1）。

.PARAMETER TargetDir
  目标安装目录，默认为 $env:USERPROFILE\.agents\skills\course-study-copilot。

.PARAMETER DryRun
  干跑模式：只打印将复制与清理的文件摘要，不实际写入目标目录。
#>
param(
  [string]$TargetDir = $(Join-Path $env:USERPROFILE '.agents\skills\course-study-copilot'),
  [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = [System.IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$resolvedTarget = [System.IO.Path]::GetFullPath($TargetDir)

if ($resolvedTarget -eq $repoRoot) {
  throw "TargetDir 不能与源码仓库目录相同：$resolvedTarget"
}

$excludedTopNames = @('.git', '.gitignore', 'node_modules', '.DS_Store', 'Thumbs.db')
$excludedDirPatterns = @('^\.git$', '^\.zhs$', '^mooc-work$', '^work.*$', '^review$', '^edge-profile$', '^node_modules$')
$excludedFilePatterns = @(
  '^\.gitignore$',
  '^\.env(\..+)?$',
  '^courses\.json$',
  '^settings\.json$',
  '^question-bank\.json$',
  '\.corrupt-',
  '\.tmp-',
  '\.log$',
  '\.jsonl$',
  '^\.DS_Store$',
  '^Thumbs\.db$'
)
$excludedRelPaths = @('scripts/sync-to-local.ps1')

function Test-ExcludedDir([string]$name) {
  foreach ($pat in $excludedDirPatterns) {
    if ($name -imatch $pat) { return $true }
  }
  return $false
}

function Test-ExcludedFile([string]$name, [string]$relUnix) {
  if ($excludedRelPaths -contains $relUnix) { return $true }
  foreach ($pat in $excludedFilePatterns) {
    if ($name -imatch $pat) { return $true }
  }
  return $false
}

function Collect-PayloadFiles([string]$dir, [string]$relPrefix) {
  $results = [System.Collections.Generic.List[object]]::new()
  foreach ($entry in (Get-ChildItem -LiteralPath $dir -Force | Sort-Object Name)) {
    $rel = if ($relPrefix) { "$relPrefix/$($entry.Name)" } else { $entry.Name }
    if ($entry.PSIsContainer) {
      if ($relPrefix -eq '' -and ($excludedTopNames -contains $entry.Name)) { continue }
      if (Test-ExcludedDir $entry.Name) { continue }
      foreach ($child in (Collect-PayloadFiles $entry.FullName $rel)) {
        $results.Add($child)
      }
    } else {
      if ($relPrefix -eq '' -and ($excludedTopNames -contains $entry.Name)) { continue }
      if (Test-ExcludedFile $entry.Name $rel) { continue }
      $results.Add([pscustomobject]@{
        Source = $entry.FullName
        RelPath = $rel
        Length = $entry.Length
      })
    }
  }
  return $results
}

$files = Collect-PayloadFiles $repoRoot ''
if ($files.Count -eq 0) {
  throw "未在 $repoRoot 找到可同步的技能文件。"
}

Write-Host ("源仓库：{0}" -f $repoRoot)
Write-Host ("目标目录：{0}" -f $resolvedTarget)
Write-Host ("模式：{0}" -f $(if ($DryRun) { 'DRY-RUN（不写入磁盘）' } else { '同步写入' }))
Write-Host ("待同步文件数：{0}" -f $files.Count)

if (-not $DryRun -and -not (Test-Path -LiteralPath $resolvedTarget)) {
  New-Item -ItemType Directory -Force -Path $resolvedTarget | Out-Null
}

$copied = [System.Collections.Generic.List[string]]::new()
foreach ($item in $files) {
  $dest = Join-Path $resolvedTarget ($item.RelPath -replace '/', '\')
  if ($DryRun) {
    Write-Host ("  [DRY-RUN] {0} ({1} B)" -f $item.RelPath, $item.Length)
  } else {
    $destDir = Split-Path -Parent $dest
    if (-not (Test-Path -LiteralPath $destDir)) {
      New-Item -ItemType Directory -Force -Path $destDir | Out-Null
    }
    Copy-Item -LiteralPath $item.Source -Destination $dest -Force
  }
  $copied.Add($item.RelPath)
}

Write-Host ""
Write-Host ("=== 同步汇总（{0} 个文件）===" -f $copied.Count)
if (-not $DryRun) {
  foreach ($rel in $copied) {
    Write-Host ("  + {0}" -f $rel)
  }
}
Write-Host "完成。"
