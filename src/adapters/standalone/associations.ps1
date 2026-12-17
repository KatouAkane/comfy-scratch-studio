# Windows PowerShell 5.1; ASCII. Manual opt-in only, no generic JSON/ZIP handler.
[CmdletBinding(SupportsShouldProcess=$true, ConfirmImpact='High')]
param([Parameter(Mandatory=$true)][ValidateSet('Install','Remove')][string]$Action,
      [switch]$PreferCompoundDoubleClick)
$ErrorActionPreference = 'Stop'
$entry = Join-Path $PSScriptRoot 'app\standalone.mjs'
$privateNode = Join-Path $env:APPDATA 'ComfyScratchStudio\runtime\node.exe'
$compound = @('.csrecipe.json', '.cspack.zip')
$root = 'Software\Classes\'
$owner = 'ComfyScratchStudioPath'
$hk = [Microsoft.Win32.Registry]::CurrentUser
if ($PSScriptRoot -notmatch '^[A-Za-z]:\\' -or $entry -match '[%\x00-\x1f"]') { throw 'Use a local installation directory.' }
if ($Action -eq 'Install') {
    if (-not [IO.File]::Exists($entry)) { throw 'Extract the complete portable package first.' }
    $node = $null
    foreach ($candidate in @((Join-Path $PSScriptRoot 'runtime\node.exe'), $privateNode)) {
        if ([IO.File]::Exists($candidate) -and $candidate -match '^[a-zA-Z]:\\' -and $candidate -notmatch '[%\x00-\x1f"]' -and
            (Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash -eq 'f8d162c0641dcee512132f3bcf8a68169c7ecb852efd8e1a46c9fec5a0f469ed') {
            $node = $candidate; break
        }
    }
    if (!$node) { throw 'Run the domestic launcher to provision the verified x64 runtime first.' }
    $command = '"' + $node + '" "' + $entry + '" "--open-file=%1"'
}
# Own only leaf keys named for this application; preserve other installations.
$specs = @()
foreach ($suffix in $compound) {
    $ext = [IO.Path]::GetExtension('example' + $suffix)
    $tag = if ($ext -eq '.json') { 'Recipe' } else { 'Pack' }
    $prog = 'ComfyScratchStudio.' + $tag + '.1'
    $verb = 'SystemFileAssociations\' + $ext + '\shell\ComfyScratchStudioReview'
    $condition = 'System.FileName:~>"' + $suffix + '"'
    $specs += @{Key=$root+$suffix; Values=@{''=$prog}}
    $specs += @{Key=$root+$prog; Values=@{''='Comfy Scratch Studio '+$tag}}
    $specs += @{Key=$root+$prog+'\shell'; Values=@{''='open'}}
    $specs += @{Key=$root+$prog+'\shell\open'; Values=@{'MultiSelectModel'='Single'}}
    $specs += @{Key=$root+$prog+'\shell\open\command'; Values=@{''=$command}}
    $values = @{'MUIVerb'='Review in Comfy Scratch Studio'; 'AppliesTo'=$condition; 'MultiSelectModel'='Single'}
    if ($PreferCompoundDoubleClick) { $values['DefaultAppliesTo'] = $condition }
    $specs += @{Key=$root+$verb; Values=$values}
    $specs += @{Key=$root+$verb+'\command'; Values=@{''=$command}}
}
foreach ($spec in $specs) {
    $k = $hk.OpenSubKey($spec.Key)
    if ($null -eq $k) { continue }
    try {
        if ($k.GetValue($owner) -cne $entry) { throw ('Refusing to replace an existing association: '+$spec.Key) }
    } finally { $k.Close() }
}
if (!$PSCmdlet.ShouldProcess('HKCU\Software\Classes: .csrecipe.json and .cspack.zip only', $Action)) { return }
if ($Action -eq 'Remove') { [array]::Reverse($specs) }
foreach ($spec in $specs) {
    $k = $hk.OpenSubKey($spec.Key, $true)
    if ($null -eq $k) {
        if ($Action -eq 'Remove') { continue }
        $k = $hk.CreateSubKey($spec.Key)
        if ($k.ValueCount -or $k.SubKeyCount) { $k.Close(); throw 'A registry key appeared during registration.' }
        $k.SetValue($owner, $entry)
    }
    $empty = $false
    try {
        if ($k.GetValue($owner) -cne $entry) { throw 'Association owner changed.' }
        if ($Action -eq 'Install') {
            foreach ($name in $spec.Values.Keys) { $k.SetValue($name, $spec.Values[$name]) }
            if ($spec.Values.ContainsKey('AppliesTo') -and !$PreferCompoundDoubleClick) { $k.DeleteValue('DefaultAppliesTo',$false) }
        } else {
            foreach ($name in $spec.Values.Keys) { $k.DeleteValue($name,$false) }
            if ($spec.Values.ContainsKey('AppliesTo')) { $k.DeleteValue('DefaultAppliesTo',$false) }
            $k.DeleteValue($owner,$false)
            $empty = $k.ValueCount -eq 0 -and $k.SubKeyCount -eq 0
        }
    } finally { $k.Close() }
    if ($empty) { $hk.DeleteSubKey($spec.Key, $false) }
}
Write-Host 'Shell preferences updated. Explorer may require sign out/in to refresh.'
