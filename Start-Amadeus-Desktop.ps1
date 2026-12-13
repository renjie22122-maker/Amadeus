param([switch]$Repair)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
. (Join-Path $PSScriptRoot 'Launcher.Common.ps1')
$taskNode = Get-AgentDemoNode
Push-Location $PSScriptRoot
try {
    # Attach to the same independent service as the browser; never create a second workspace.
    $taskPreviousBackend = $env:AMADEUS_BACKEND_URL
    if ($Repair) {
        Write-Output 'STAGE repair'
        & (Join-Path $PSScriptRoot 'First-Start-Amadeus.ps1') -SetupOnly -NoBrowser
    }
    Write-Output 'STAGE check'
    foreach ($file in @('node_modules/electron/path.txt','build/server/main.js','dist/index.html')) {
        if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot $file))) { throw "Missing $file. Use Repair." }
    }
    if (-not $env:AMADEUS_BACKEND_URL) {
        $taskUrl = 'http://127.0.0.1:8810'
        if (-not (Test-AmadeusHealth $taskUrl)) {
            Write-Output 'STAGE service'
            & (Join-Path $PSScriptRoot 'Start-Amadeus.ps1') -NoBrowser -PreparedOnly
        }
        if (-not (Test-AmadeusHealth $taskUrl)) { throw 'Shared Amadeus service is not ready; desktop was not opened with a separate database.' }
        $env:AMADEUS_BACKEND_URL = $taskUrl
    }
    Write-Output 'STAGE window'
    & $taskNode desktop/launch.mjs --detach
    if ($LASTEXITCODE -ne 0) { throw 'Amadeus desktop exited with an error. Run pnpm install and pnpm build before the first desktop launch.' }
} finally { $env:AMADEUS_BACKEND_URL = $taskPreviousBackend; Pop-Location }
