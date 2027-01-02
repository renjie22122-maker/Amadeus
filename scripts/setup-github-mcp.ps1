# Installs the scoped launcher for Amadeus. Prints only the MCP settings object.
[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
if ($env:OS -ne 'Windows_NT' -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {throw 'Requires Windows x64'}
$version = 'v2.4.2'
$zipHash = '56b1fdcaa3a1cb6b596a8ca22a37e5d597846553ad9b7f551eada6651ad63aa0'
$serverHash = '45b2c613d9dc1fc333973b7e89808c983d892e344891b50b205a34de4965d5bf'
$gh=Join-Path $env:ProgramFiles 'GitHub CLI\gh.exe'
$node=Join-Path $env:ProgramFiles 'nodejs\node.exe'
if (!(Test-Path -LiteralPath $node -PathType Leaf)) {throw 'Install Node.js 24+ in Program Files.'}
if (!(Test-Path -LiteralPath $gh -PathType Leaf)) {throw 'Install GitHub CLI in Program Files and sign in with gh auth login.'}
$root=Join-Path $env:LOCALAPPDATA ('Amadeus\integrations\github-mcp\'+$version)
if (!(Test-Path -LiteralPath $root)) {New-Item -ItemType Directory -Path $root|Out-Null}
if((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Expected a local installation folder'}
$asset='github-mcp-server_Windows_x86_64.zip'
$archive=Join-Path $root $asset
if(!(Test-Path -LiteralPath $archive)){
  & $gh release download $version --repo github/github-mcp-server --pattern $asset --dir $root
  if ($LASTEXITCODE -ne 0){throw 'GitHub release download failed'}
}
if((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $zipHash){throw 'Unexpected GitHub release digest'}
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip=[System.IO.Compression.ZipFile]::OpenRead($archive)
try {
  foreach ($name in @('github-mcp-server.exe','LICENSE','README.md')){
    $target=Join-Path $root $name
    if (!(Test-Path -LiteralPath $target)){[System.IO.Compression.ZipFileExtensions]::ExtractToFile($zip.GetEntry($name),$target,$false)}
  }
}finally{$zip.Dispose()}
if((Get-FileHash -LiteralPath (Join-Path $root 'github-mcp-server.exe') -Algorithm SHA256).Hash -ne $serverHash){throw 'Unexpected GitHub MCP digest'}
$source=Join-Path $PSScriptRoot 'github-mcp-readonly.cjs'
$launcher=Join-Path $root ('amadeus-'+(Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash.Substring(0,16)+'.cjs')
if(!(Test-Path -LiteralPath $launcher)){[IO.File]::Copy($source,$launcher,$false)}
if((Get-FileHash -LiteralPath $launcher).Hash -ne (Get-FileHash -LiteralPath $source).Hash){throw 'Unexpected launcher digest'}
& $node $launcher --settings
if($LASTEXITCODE -ne 0){throw 'Launcher check failed'}
