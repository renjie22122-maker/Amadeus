param([switch]$Shortcut)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$runtime = Join-Path $root '.desktop-runtime'
New-Item -ItemType Directory -Path $runtime -Force | Out-Null
$icon = Join-Path $runtime 'launcher.ico'
$target = Join-Path $runtime 'AmadeusLauncher.exe'
$compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
Add-Type -AssemblyName System.Drawing
$image = [Drawing.Image]::FromFile((Join-Path $PSScriptRoot 'icon.png'))
try {
    $bitmap = New-Object Drawing.Bitmap($image, 64, 64)
    try {
        $stream = [IO.File]::Create($icon)
        try { [Drawing.Icon]::FromHandle($bitmap.GetHicon()).Save($stream) }
        finally { $stream.Dispose() }
    } finally { $bitmap.Dispose() }
} finally { $image.Dispose() }
$tmp = Join-Path $runtime ('launcher-' + [guid]::NewGuid().ToString('N') + '.exe')
& $compiler /nologo /codepage:65001 /target:winexe /optimize+ "/win32icon:$icon" "/out:$tmp" (Join-Path $PSScriptRoot 'Launcher.cs')
if ($LASTEXITCODE -ne 0) { throw 'Launcher compilation failed.' }
if (Test-Path -LiteralPath $target) { [IO.File]::Replace($tmp,$target,(Join-Path $runtime 'launcher.previous.exe')) }
else { [IO.File]::Move($tmp,$target) }
if ($Shortcut) {
    $link = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Amadeus Desktop.lnk'
    $shell = New-Object -ComObject WScript.Shell
    $newLink = Join-Path $runtime 'Amadeus Desktop.lnk'
    $entry = $shell.CreateShortcut($newLink)
    $entry.TargetPath = $target
    $entry.Arguments = ''
    $entry.Description = 'Amadeus Desktop'
    $entry.WorkingDirectory = $root
    $entry.IconLocation = "$target,0"
    $entry.Save()
    if (Test-Path -LiteralPath $link) {
        $backup = Join-Path $runtime ('desktop-' + (Get-Date -Format 'yyyyMMdd-HHmmss-fff') + '.lnk')
        Copy-Item -LiteralPath $link -Destination $backup
        Write-Host "Original shortcut: $backup"
    }
    Copy-Item -LiteralPath $newLink -Destination $link -Force
    if ($shell.CreateShortcut($link).TargetPath -ne $target) { throw 'Shortcut verification failed.' }
}
Write-Host "Launcher ready: $target"
