param([switch]$Diagnostic, [switch]$Domestic, [switch]$PrepareRuntime)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = Join-Path $env:APPDATA 'ComfyScratchStudio'
$runtime = Join-Path $root 'runtime'
$installed = Join-Path $runtime 'node.exe'

function Find-StudioNode {
    $paths = @((Join-Path $PSScriptRoot 'runtime\node.exe'), $installed)
    if ($Domestic) {
        foreach ($candidate in $paths) {
            if ([IO.File]::Exists($candidate) -and (Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash -eq 'f8d162c0641dcee512132f3bcf8a68169c7ecb852efd8e1a46c9fec5a0f469ed') { return $candidate }
        }
        return
    }
    $paths += @(Get-Command node.exe -CommandType Application -All -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty Source)
    $programs = Join-Path $env:LOCALAPPDATA 'Programs'
    $roots = @((Join-Path $programs 'ComfyUI'), (Join-Path $env:ProgramFiles 'ComfyUI'),
        (Join-Path $PSScriptRoot '..\ComfyUI_windows_portable'), (Join-Path $PSScriptRoot '..\ComfyUI'))
    if ($env:COMFY_INSTALL_DIR) { $roots += $env:COMFY_INSTALL_DIR }
    foreach ($drive in Get-PSDrive -PSProvider FileSystem) {
        foreach ($folder in 'ComfyUI_windows_portable','ComfyUI') {
            $roots += Join-Path $drive.Root $folder
        }
    }
    $roots += @((Join-Path $programs 'DSH NEXT'), (Join-Path $env:ProgramFiles 'DSH NEXT'))
    foreach ($dir in $roots) {
        foreach ($rel in 'node.exe','node\node.exe','runtime\node.exe','resources\node.exe','resources\node\node.exe','resources\app.asar.unpacked\node.exe') {
            $paths += Join-Path $dir $rel
        }
    }
    foreach ($file in $paths) {
        if (Test-Path -LiteralPath $file -PathType Leaf) {
            try {
                $v = & $file --version 2>$null
                if ($LASTEXITCODE -eq 0 -and $v -match '^v(\d+)\.' -and [int]$Matches[1] -ge 20) { return $file }
            } catch { continue }
        }
    }
}

function Install-StudioNode {
    # https://nodejs.org/en/blog/release/v22.23.1
    $version = 'v22.23.1'
    $expected = '7df0bc9375723f4a86b3aa1b7cc73342423d9677a8df4538aca31a049e309c29'
    $name = "node-$version-win-x64"
    $notice = '未找到 Node 20 或更高版本。正在下载便携版 Node 22，校验通过后仅保存到工坊数据目录。'
    if ($Diagnostic) { Write-Host $notice }
    else { [void](New-Object -ComObject WScript.Shell).Popup($notice, 4, 'Comfy Scratch Studio', 64) }
    [void][IO.Directory]::CreateDirectory($runtime)
    $zip = [IO.Path]::GetTempFileName()
    $tmp = Join-Path $runtime ([IO.Path]::GetRandomFileName())
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        try {
            Invoke-WebRequest -UseBasicParsing -TimeoutSec 90 -Uri "https://npmmirror.com/mirrors/node/$version/$name.zip" -OutFile $zip
        } catch {
            Invoke-WebRequest -UseBasicParsing -TimeoutSec 120 -Uri "https://nodejs.org/dist/$version/$name.zip" -OutFile $zip
        }
        if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $expected) {
            throw '便携版 Node 校验失败，已停止安装。'
        }
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $archive = [IO.Compression.ZipFile]::OpenRead($zip)
        try {
            [IO.Compression.ZipFileExtensions]::ExtractToFile($archive.GetEntry("$name/node.exe"), $tmp)
        } finally { $archive.Dispose() }
        if ((Get-FileHash -LiteralPath $tmp -Algorithm SHA256).Hash -ne 'f8d162c0641dcee512132f3bcf8a68169c7ecb852efd8e1a46c9fec5a0f469ed') {
            throw 'Extracted Node checksum did not match.'
        }
        if ($Domestic -and [IO.File]::Exists($installed)) { throw 'Existing unverified runtime retained. Move it aside before retrying.' }
        # Same directory, same volume. If another installer wins the race,
        # never overwrite its executable after the earlier existence check.
        [IO.File]::Move($tmp, $installed)
    } finally {
        Remove-Item -LiteralPath $zip,$tmp -Force -ErrorAction SilentlyContinue
    }
    return $installed
}

try {
    if ($PrepareRuntime) {
        if ([IO.File]::Exists($installed)) { throw 'Existing runtime retained. Verify it before continuing.' }
        $question = 'Install verified Node.js v22.23.1 x64 under your profile? Sources: npmmirror, then nodejs.org.'
        if ((New-Object -ComObject WScript.Shell).Popup($question, 0, 'Comfy Scratch Studio', 292) -ne 6) { exit 1 }
        $Domestic = $true
        [void](Install-StudioNode)
        exit 0
    }
    $node = Find-StudioNode
    if (!$node) {
        if ($Domestic -and (Read-Host 'Fetch and verify Node v22.23.1 x64 (npmmirror, then nodejs.org)? [y/N]') -ne 'y') { exit 1 }
        $node = Install-StudioNode
    }
    $entry = Join-Path $PSScriptRoot 'app\standalone.mjs'
    if ($Diagnostic) { & $node $entry; exit $LASTEXITCODE }
    Start-Process -FilePath $node -ArgumentList ('"' + $entry + '"') -WindowStyle Hidden
} catch {
    if ($Diagnostic) { throw }
    [void](New-Object -ComObject WScript.Shell).Popup($_.Exception.Message, 0, 'Comfy Scratch Studio', 16)
    exit 1
}
