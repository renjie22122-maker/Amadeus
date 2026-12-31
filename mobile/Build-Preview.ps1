#Requires -Version 7.3
# Local preview builds only. Reuse an existing debug key, never generate one implicitly.
[CmdletBinding()]
param(
    [string]$Sdk = $env:ANDROID_HOME,
    [string]$Jdk = $env:JAVA_HOME,
    [string]$DebugKeystore = (Join-Path $HOME '.android\debug.keystore'),
    [string]$PreviousApk,
    [string]$OutputDirectory = (Join-Path $PSScriptRoot '../release')
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$app = Join-Path $PSScriptRoot 'android/app'
$src = Join-Path $app 'src/main'
$gradle = Get-Content -LiteralPath "$app/build.gradle" -Raw -Encoding utf8

function Get-AndroidSetting([string]$Name) {
    if ($gradle -notmatch "(?m)^\s*$Name\s+'?([\w.-]+)'?\s*$") { throw "Missing Android setting $Name" }
    return $Matches[1]
}
$version = Get-AndroidSetting versionName
if ($version -notmatch '^(\d+\.\d+\.\d+)-preview$') { throw 'Expected a preview build' }
$number = $Matches[1]
$versionCode = [int](Get-AndroidSetting versionCode)
$minSdk = [int](Get-AndroidSetting minSdk)
$targetSdk = [int](Get-AndroidSetting targetSdk)
$id = Get-AndroidSetting applicationId
$android = Join-Path $Sdk "platforms/android-$(Get-AndroidSetting compileSdk)/android.jar"
$bt = Join-Path $Sdk "build-tools/$(Get-AndroidSetting buildToolsVersion)"
$java = Join-Path $Jdk 'bin/java.exe'
$signer = Join-Path $bt 'lib/apksigner.jar'
foreach ($file in @($DebugKeystore, $android, $java, $signer, "$bt/aapt2.exe", "$bt/zipalign.exe", "$bt/lib/d8.jar")) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing $file" }
}

function Get-AndroidCertificate([string]$Path) {
    $proof = & $java -jar $signer verify --print-certs $Path
    $cert = $proof | Select-String '^Signer #\d+ certificate SHA-256 digest: ([0-9a-fA-F]{64})$'
    if (@($cert).Count -ne 1) { throw "Expected one verified signer in $Path" }
    return $cert.Matches[0].Groups[1].Value
}
function Assert-AndroidArchive([string]$Path, [string]$Package) {
    $zip = [IO.Compression.ZipFile]::OpenRead($Path)
    try {
        $names = @($zip.Entries.FullName)
        $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        foreach ($entry in $names) {
            if ($entry.Contains('\') -or $entry.StartsWith('/') -or $entry.Split('/') -contains '..' -or !$seen.Add($entry)) {
                throw "Unexpected APK entry $entry"
            }
        }
        foreach ($item in @('AndroidManifest.xml','classes.dex','resources.arsc')) {
            if (!$seen.Contains($item)) { throw "Missing $item" }
        }
        foreach ($asset in Get-ChildItem -LiteralPath "$src/assets" -File -Recurse) {
            $expected = [IO.Path]::GetRelativePath($src,$asset.FullName).Replace('\','/')
            if (!$seen.Contains($expected) -or $zip.GetEntry($expected).Length -ne $asset.Length) {
                throw "Missing or incomplete asset $expected"
            }
        }
    } finally { $zip.Dispose() }
    & "$bt/zipalign.exe" -c 4 $Path
    $info = (& "$bt/aapt2.exe" dump badging $Path) -join [Environment]::NewLine
    if (!$info.Contains("package: name='$Package' versionCode='$versionCode'") -or
        !$info.Contains("launchable-activity: name='$id.MainActivity'") -or
        !$info.Contains("minSdkVersion:'$minSdk'") -or !$info.Contains("targetSdkVersion:'$targetSdk'")) {
        throw "Invalid Android manifest in $Path"
    }
}
$stage = Join-Path $app ('build/local-preview/' + [Guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path "$stage/gen","$stage/classes","$stage/dex"
$null = New-Item -ItemType Directory -Force -Path $OutputDirectory
$manifest = Get-Content -LiteralPath "$src/AndroidManifest.xml" -Raw -Encoding utf8
$attrs = "<manifest package='$id' android:versionCode='$versionCode' android:versionName='$version' "
$manifest = $manifest.Replace('<manifest ', $attrs).Replace('<application ', "<uses-sdk android:minSdkVersion='$minSdk' android:targetSdkVersion='$targetSdk'/><application android:debuggable='false' ")
& "$bt/aapt2.exe" compile --dir "$src/res" -o "$stage/res.zip"
$previous = if ($PreviousApk) { Get-AndroidCertificate $PreviousApk }
$updateSigner = ''
foreach ($flavor in @('update','parallel')) {
    $parallel = $flavor -eq 'parallel'
    $package = if ($parallel) { "$id.parallel" } else { $id }
    $xml = $manifest
    if ($parallel) {
        $xml = $xml.Replace('android:label="Amadeus"','android:label="Amadeus 共存版"').Replace('android:label="Amadeus 手机操作"','android:label="Amadeus 共存版手机操作"')
    }
    Set-Content -LiteralPath "$stage/AndroidManifest.xml" -Value $xml -Encoding utf8NoBOM
    $base = "$stage/$flavor-base.apk"
    # Keep Java component names and resource IDs stable across application IDs.
    & "$bt/aapt2.exe" link -o $base -I $android --manifest "$stage/AndroidManifest.xml" --rename-manifest-package $package --java "$stage/gen" "$stage/res.zip"
    if (!$parallel) {
        $sources = (Get-ChildItem "$src/java","$stage/gen" -File -Filter '*.java' -Recurse).FullName
        & "$Jdk/bin/javac.exe" -source 17 -target 17 -encoding UTF-8 -cp $android -d "$stage/classes" $sources
        & "$Jdk/bin/jar.exe" cf "$stage/all.jar" -C "$stage/classes" .
        & $java -cp "$bt/lib/d8.jar" com.android.tools.r8.D8 --release --min-api $minSdk --lib $android --output "$stage/dex" "$stage/all.jar"
    }
    # jar normalizes ZIP paths on Windows. Do not pass -A to aapt2 here.
    & "$Jdk/bin/jar.exe" uf $base -C $src assets -C "$stage/dex" classes.dex
    & "$bt/zipalign.exe" -f 4 $base "$stage/$flavor-aligned.apk"
    $name = "Amadeus-Mobile-$number-$flavor.apk"
    $apk = Join-Path $stage $name
    & $java -jar $signer sign --ks $DebugKeystore --ks-key-alias androiddebugkey --ks-pass pass:android --key-pass pass:android --v4-signing-enabled false --out $apk "$stage/$flavor-aligned.apk"
    Assert-AndroidArchive $apk $package
    $fingerprint = Get-AndroidCertificate $apk
    if (!$parallel) { $updateSigner = $fingerprint }
    if ($fingerprint -ne $updateSigner) { throw 'Preview keys changed during build' }
    if (!$parallel -and $previous -and $previous -ne $fingerprint) {
        Write-Warning 'The supplied APK has a different certificate. Use the parallel build or rebuild with the original signing key.'
    }
    $dest = Join-Path $OutputDirectory $name
    if ((Test-Path -LiteralPath $dest) -and (Get-AndroidCertificate $dest) -ne $fingerprint) {
        throw "Refusing to replace a build from another signing key: $dest"
    }
    Copy-Item -LiteralPath $apk -Destination $dest
    [PSCustomObject]@{ File=$dest; Package=$package; Certificate=$fingerprint; SHA256=(Get-FileHash -Algorithm SHA256 -LiteralPath $dest).Hash }
}
