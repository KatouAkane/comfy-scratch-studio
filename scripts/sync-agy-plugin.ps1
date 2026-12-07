<#
.SYNOPSIS
  Syncs the built Antigravity MCP App plugin bundle (`dist/agy-plugin/`) into
  `~/.gemini/config/plugins/comfy-scratch/` cleanly and idempotently.

.DESCRIPTION
  - Never modifies `~/.gemini/config/config.json` or `${PLUGIN_DATA}` persistent user state.
  - Verifies all 6 required AGY plugin artifacts before touching the destination directory.
  - Compatible with Windows PowerShell 5.1 and PowerShell 7+.

.PARAMETER TargetDir
  Override install destination (default: "$HOME\.gemini\config\plugins\comfy-scratch").

.PARAMETER SkipBuild
  Skip running `npm.cmd run build:agy` and sync existing `dist/agy-plugin/` directly.

.PARAMETER DryRun
  Print planned operations without writing to disk.

.PARAMETER RefreshMcp
  After syncing, ask the running Antigravity Language Server to restart `comfy-scratch_studio`
  when `ANTIGRAVITY_CSRF_TOKEN` is available in the shell environment.
#>
[CmdletBinding()]
param(
  [string]$TargetDir = (Join-Path $HOME '.gemini\config\plugins\comfy-scratch'),
  [switch]$SkipBuild,
  [switch]$DryRun,
  [switch]$RefreshMcp
)

$ErrorActionPreference = 'Stop'

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$SourceDir = Join-Path $ProjectRoot 'dist\agy-plugin'

$RequiredRelativeFiles = @(
  'plugin.json',
  'mcp_config.json',
  'assets\logo.svg',
  'rules\AGENTS.md',
  'server\index.mjs',
  'ui\app.html'
)

if (-not $SkipBuild) {
  Write-Host "[sync-agy-plugin] Building AGY MCP App bundle via npm.cmd run build:agy ..."
  Push-Location $ProjectRoot
  try {
    & npm.cmd run build:agy
    if ($LASTEXITCODE -ne 0) {
      throw "npm.cmd run build:agy failed with exit code $LASTEXITCODE"
    }
  }
  finally {
    Pop-Location
  }
}

if (-not (Test-Path -LiteralPath $SourceDir -PathType Container)) {
  throw "Missing build output directory: $SourceDir (run 'npm.cmd run build:agy' first)."
}

foreach ($rel in $RequiredRelativeFiles) {
  $srcFile = Join-Path $SourceDir $rel
  if (-not (Test-Path -LiteralPath $srcFile -PathType Leaf)) {
    throw "Missing required AGY plugin artifact: $srcFile"
  }
}

$HtmlInfo = Get-Item -LiteralPath (Join-Path $SourceDir 'ui\app.html')
if ($HtmlInfo.Length -gt 10485760) {
  throw "ui/app.html exceeds 10 MiB limit ($($HtmlInfo.Length) bytes)."
}

$ResolvedTarget = [System.IO.Path]::GetFullPath($TargetDir)
Write-Host "[sync-agy-plugin] Source : $SourceDir"
Write-Host "[sync-agy-plugin] Target : $ResolvedTarget"

if ($DryRun) {
  Write-Host "[sync-agy-plugin] [DryRun] Would sync $($RequiredRelativeFiles.Count) artifacts to $ResolvedTarget"
  foreach ($rel in $RequiredRelativeFiles) {
    Write-Host "  - $rel"
  }
  exit 0
}

if (-not (Test-Path -LiteralPath $ResolvedTarget -PathType Container)) {
  New-Item -ItemType Directory -Path $ResolvedTarget -Force | Out-Null
}

# Copy every built artifact atomically (write temp + replace) so running readers never observe partial files
$AllowedRelSet = @{}
foreach ($rel in $RequiredRelativeFiles) {
  $AllowedRelSet[$rel.ToLowerInvariant()] = $true
  $srcPath = Join-Path $SourceDir $rel
  $dstPath = Join-Path $ResolvedTarget $rel
  $dstParent = Split-Path -Parent $dstPath
  if (-not (Test-Path -LiteralPath $dstParent -PathType Container)) {
    New-Item -ItemType Directory -Path $dstParent -Force | Out-Null
  }
  $tmpPath = "$dstPath.sync-$PID.tmp"
  Copy-Item -LiteralPath $srcPath -Destination $tmpPath -Force
  Move-Item -LiteralPath $tmpPath -Destination $dstPath -Force
}

# Prune obsolete files inside target plugin directory (never touches sibling plugin-data or config.json)
$ExistingFiles = Get-ChildItem -LiteralPath $ResolvedTarget -Recurse -File
foreach ($file in $ExistingFiles) {
  $relPath = $file.FullName.Substring($ResolvedTarget.Length).TrimStart('\', '/')
  if (-not $AllowedRelSet.ContainsKey($relPath.ToLowerInvariant())) {
    Remove-Item -LiteralPath $file.FullName -Force
  }
}

Write-Host "[sync-agy-plugin] Synced $($RequiredRelativeFiles.Count) files successfully."

if ($RefreshMcp) {
  $csrf = $env:ANTIGRAVITY_CSRF_TOKEN
  $lsAddr = if ($env:ANTIGRAVITY_LS_ADDRESS) { $env:ANTIGRAVITY_LS_ADDRESS } else { 'localhost:5387' }
  if (-not $csrf) {
    Write-Warning '[sync-agy-plugin] ANTIGRAVITY_CSRF_TOKEN not set; restart comfy-scratch_studio from Antigravity MCP Servers settings.'
  }
  else {
    $uri = "http://$lsAddr/exa.language_server_pb.LanguageServerService/RefreshMcpServers"
    Write-Host "[sync-agy-plugin] Refreshing MCP server 'comfy-scratch_studio' at $lsAddr ..."
    try {
      Invoke-RestMethod -Method Post -Uri $uri -Headers @{
        'Content-Type'      = 'application/json'
        'x-codeium-csrf-token' = $csrf
      } -Body '{"serverName":"comfy-scratch_studio"}' | Out-Null
      Write-Host "[sync-agy-plugin] RefreshMcpServers succeeded."
    }
    catch {
      Write-Warning "[sync-agy-plugin] RefreshMcpServers failed: $($_.Exception.Message)"
    }
  }
}
