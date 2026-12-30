param(
    [string]$Sdk = "$env:LOCALAPPDATA/Android/Sdk",
    [string]$Keystore = "$PSScriptRoot/build/board-local.jks",
    [string]$Alias = 'board-local',
    [string]$OutFile = "$PSScriptRoot/build/board-local.apk",
    [switch]$Release
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$build = New-Item -Force -ItemType Directory "$PSScriptRoot/build"
$classes = New-Item -Force -ItemType Directory "$build/classes"
$dex = New-Item -Force -ItemType Directory "$build/dex"
$tools = Join-Path $Sdk 'build-tools/35.0.0'
$jar = Join-Path $Sdk 'platforms/android-35/android.jar'
if ($Release -and !(Test-Path -LiteralPath $Keystore -PathType Leaf)) {
    throw 'A release requires the existing signing keystore.'
}
if (!$env:BOARD_APK_KEY_PASSWORD) { throw 'Set BOARD_APK_KEY_PASSWORD for the signing keystore.' }
& javac -encoding UTF-8 --release 8 -classpath $jar -d $classes "$PSScriptRoot/src/ru/endls/board/BoardActivity.java"
& jar cf "$build/classes.jar" -C $classes .
& "$tools/d8.bat" --lib $jar --min-api 26 --output $dex "$build/classes.jar"
& "$tools/aapt.exe" package -f -M "$PSScriptRoot/AndroidManifest.xml" -S "$PSScriptRoot/src/main/res" -I $jar -F "$build/unsigned.apk"
Push-Location $dex
try { & "$tools/aapt.exe" add "$build/unsigned.apk" classes.dex }
finally { Pop-Location }
& "$tools/zipalign.exe" -f -p 4 "$build/unsigned.apk" "$build/aligned.apk"
if (!(Test-Path -LiteralPath $Keystore)) {
    & keytool -genkeypair -keystore $Keystore -storepass:env BOARD_APK_KEY_PASSWORD -keypass:env BOARD_APK_KEY_PASSWORD -alias $Alias -keyalg RSA -keysize 2048 -validity 10000 -dname 'CN=Board Local'
}
& "$tools/apksigner.bat" sign --ks $Keystore --ks-key-alias $Alias --ks-pass env:BOARD_APK_KEY_PASSWORD --out $OutFile "$build/aligned.apk"
& "$tools/apksigner.bat" verify --verbose "$OutFile"
