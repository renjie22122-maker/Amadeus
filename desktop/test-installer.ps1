# Windows NSIS integration test. Refuse to run on top of an installed copy.
$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$version = (Get-Content -Raw -LiteralPath (Join-Path $project 'package.json') | ConvertFrom-Json).version
$setup = Join-Path $project "release\Amadeus-Setup-$version-x64.exe"
$guid = '49762ad3-598e-59d0-bf7f-2190697c6462'
$entry = "Microsoft\Windows\CurrentVersion\Uninstall\$guid"
$installKey = "HKCU:\Software\$guid"
$uninstallKey = "HKCU:\Software\$entry"
$programs = [Environment]::GetFolderPath('Programs')
$desktop = [Environment]::GetFolderPath('DesktopDirectory')
$uninstallLink = Join-Path $programs 'Uninstall Amadeus.lnk'
$launchLink = Join-Path $programs 'Amadeus (Standalone).lnk'
$desktopLink = Join-Path $desktop 'Amadeus (Standalone).lnk'
foreach ($base in @('HKCU:\Software','HKLM:\Software','HKCU:\Software\WOW6432Node','HKLM:\Software\WOW6432Node')) {
    if ((Test-Path -LiteralPath "$base\$guid") -or (Test-Path -LiteralPath "$base\$entry")) {
        throw 'Amadeus is already registered. Use a clean Windows test account.'
    }
}
foreach ($path in @($uninstallLink, $launchLink, $desktopLink, "$env:LOCALAPPDATA\amadeus-updater\installer.exe")) {
    if (Test-Path -LiteralPath $path) { throw "Existing installation artifact: $path" }
}
if (Get-Process -Name 'Amadeus' -ErrorAction SilentlyContinue) { throw 'An installed app is running.' }
if (-not (Test-Path -LiteralPath $setup -PathType Leaf) -or (Get-Item -LiteralPath $setup).LinkType) { throw 'No local installer' }
$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('amadeus-test-' + [guid]::NewGuid().ToString('N'))
$target = Join-Path $testRoot 'Windows QA\Amadeus'
$remove = Join-Path $target 'Uninstall Amadeus.exe'
$module = Join-Path $target 'resources\app\build\server\services\review-command.js'
$probe = Join-Path $target 'resources\verify-install.mjs'
$node = Join-Path $target 'resources\runtime\node.exe'
New-Item -ItemType Directory -Path $testRoot | Out-Null
function Assert-TestInstallation {
    if ((Get-ItemProperty -LiteralPath $installKey).InstallLocation -ne $target -or
        (Get-Item -LiteralPath $target).FullName -ne $target -or (Get-Item -LiteralPath $target).LinkType -or
        (Get-Item -LiteralPath $testRoot).LinkType -or (Get-Item -LiteralPath (Split-Path -Parent $target)).LinkType) {
        throw 'Not the intended test folder'
    }
    $row = Get-ItemProperty -LiteralPath $uninstallKey
    if ($row.DisplayVersion -ne $version -or $row.UninstallString -ne ('"'+$remove+'" /currentuser')) {
        throw 'Unexpected uninstall registration'
    }
}
function Install-TestPackage {
    $p = Start-Process -FilePath $setup -ArgumentList "/S /currentuser /D=$target" -PassThru -WindowStyle Hidden
    if (-not $p.WaitForExit(300000) -or $p.ExitCode -ne 0) { throw "Setup failed ($($p.ExitCode)) in $target" }
    Assert-TestInstallation
    foreach ($file in @($module,$probe,$node,$remove,$launchLink,$desktopLink,$uninstallLink)) {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf) -or (Get-Item -LiteralPath $file).LinkType) {
            throw "Missing or unexpected file: $file"
        }
    }
    & $node $probe
    if ($LASTEXITCODE -ne 0) { throw 'Installed payload failed verification' }
    Write-Host 'Installed files, shortcuts and Windows registration verified.'
}
Write-Host "Temporary installation: $target"
Install-TestPackage
# Simulate a missing backend module and a lost uninstaller only in this new fixture.
Assert-TestInstallation
$backup = Join-Path $testRoot 'module.backup'
$removeBackup = Join-Path $testRoot 'uninstaller.backup'
Move-Item -LiteralPath $module -Destination $backup
& $node $probe
if ($LASTEXITCODE -ne 1) { throw 'Missing backend module was not detected' }
Move-Item -LiteralPath $remove -Destination $removeBackup
Assert-TestInstallation
Install-TestPackage
if ((Get-FileHash -LiteralPath $module).Hash -ne (Get-FileHash -LiteralPath $backup).Hash -or
    (Get-FileHash -LiteralPath $remove).Hash -ne (Get-FileHash -LiteralPath $removeBackup).Hash) {
    throw 'Reinstallation did not restore both files'
}
Write-Host 'Repair by reinstallation passed.'
& node (Join-Path $PSScriptRoot 'smoke.mjs') (Join-Path $target 'Amadeus.exe')
if ($LASTEXITCODE -ne 0) { throw 'Installed desktop smoke failed' }
Assert-TestInstallation
$p = Start-Process -FilePath $remove -ArgumentList '/currentuser /S' -PassThru -WindowStyle Hidden
if (-not $p.WaitForExit(120000) -or $p.ExitCode -ne 0) { throw 'Test uninstall failed' }
$watch = [Diagnostics.Stopwatch]::StartNew()
while ($watch.Elapsed.TotalSeconds -lt 120 -and (Test-Path -LiteralPath $uninstallKey)) { Start-Sleep -Milliseconds 500 }
foreach ($path in @($uninstallKey,$installKey,$launchLink,$desktopLink,$uninstallLink,$remove,$module,(Join-Path $target 'Amadeus.exe'))) {
    if (Test-Path -LiteralPath $path) { throw "Uninstall left $path" }
}
Write-Host 'Test application uninstalled. Registration and shortcuts removed.'
