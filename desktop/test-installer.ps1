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
$module = Join-Path $target 'resources\app\build\server\main.js'
$probe = Join-Path $target 'resources\verify-install.mjs'
$node = Join-Path $target 'resources\runtime\node.exe'
New-Item -ItemType Directory -Path $testRoot | Out-Null
$testProfile = Join-Path $testRoot 'Profile'
$testData = Join-Path $testProfile 'agent'
$testLocal = Join-Path $testRoot 'Local'
$snapshotRoot = Join-Path $testLocal 'Amadeus\Backups'
New-Item -ItemType Directory -Path $testData,$testLocal | Out-Null
function Invoke-TestSetup {
    # Scope all test data paths to this setup process. Never exercise backup
    # against the test account's normal data, even if registration is missing.
    $previous = $env:AGENTDEMO_DATA_DIR,$env:AMADEUS_DESKTOP_USER_DATA,$env:LOCALAPPDATA
    try {
        $env:AGENTDEMO_DATA_DIR = $testData
        $env:AMADEUS_DESKTOP_USER_DATA = $testProfile
        $env:LOCALAPPDATA = $testLocal
        $p = Start-Process -FilePath $setup -ArgumentList "/S /currentuser /D=$target" -PassThru -WindowStyle Hidden
        if (-not $p.WaitForExit(300000)) { throw 'Installer timed out' }
        return $p.ExitCode
    } finally {
        $env:AGENTDEMO_DATA_DIR,$env:AMADEUS_DESKTOP_USER_DATA,$env:LOCALAPPDATA = $previous
    }
}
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
    $code = Invoke-TestSetup
    if ($code -ne 0) { throw "Setup failed ($code) in $target" }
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
if (Test-Path -LiteralPath $snapshotRoot) { throw 'Fresh install produced a backup' }
$sample = Join-Path $testData 'settings.json'
$broken = Join-Path $testData 'agent.sqlite'
$marker = Join-Path $target 'pre-upgrade-test-marker.txt'
Set-Content -LiteralPath $sample -Value '{"fixture":"preserve"}' -Encoding utf8
Set-Content -LiteralPath $marker -Value 'Old program is still here'
Set-Content -LiteralPath $broken -Value 'Broken SQLite fixture'
if ((Invoke-TestSetup) -ne 14) { throw 'Setup failed to block a bad database' }
Assert-TestInstallation
if (-not (Test-Path -LiteralPath $marker) -or @(Get-ChildItem -LiteralPath $snapshotRoot -Force).Count) {
    throw 'Old installation changed or a partial backup was published'
}
Move-Item -LiteralPath $broken -Destination (Join-Path $testRoot 'corrupt-test-db')
Write-Host 'Setup stopped before removing the previous installation on backup failure.'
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
$snapshots = @(Get-ChildItem -LiteralPath $snapshotRoot -Directory)
if ($snapshots.Count -ne 1) { throw 'Expected a single pre-upgrade snapshot' }
$savedSettings = Join-Path $snapshots[0].FullName 'agent\settings.json'
$manifest = Get-Content -LiteralPath (Join-Path $snapshots[0].FullName 'manifest.json') -Raw | ConvertFrom-Json
if ($manifest.beforeVersion -ne $version -or
    (Get-FileHash -LiteralPath $sample).Hash -ne (Get-FileHash -LiteralPath $savedSettings).Hash) {
    throw 'Setup did not retain and back up the original settings'
}
Write-Host 'Installer backup and existing settings verified.'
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
