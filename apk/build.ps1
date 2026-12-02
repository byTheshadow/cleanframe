# 一键构建 debug APK。
#
# 这台机器的 F: 盘小文件写入比 C: 慢约 200 倍，所以 npm 缓存与 Gradle 家目录
# 都必须在临时目录里，否则单个依赖要跑几十秒。工具链（JDK）也放在工作区，
# 不安装到系统。

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path

$env:JAVA_HOME = 'F:\github\cleanframe-xhs-starter\toolchain\jdk21\jdk-21.0.13.1+2'
$env:ANDROID_HOME = Join-Path $env:LOCALAPPDATA 'Android\Sdk'
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
$env:GRADLE_USER_HOME = Join-Path $env:TEMP 'gradle-home'
$env:Path = "$env:JAVA_HOME\bin;$env:ANDROID_HOME\platform-tools;$env:Path"

if (-not (Test-Path $env:JAVA_HOME)) { throw "JDK 不存在: $env:JAVA_HOME" }
if (-not (Test-Path $env:ANDROID_HOME)) { throw "Android SDK 不存在: $env:ANDROID_HOME" }

Push-Location $root
try {
  if (Test-Path 'android') {
    # Gradle 需要知道 SDK 在哪
    "sdk.dir=$($env:ANDROID_HOME -replace '\\','\\')" |
      Set-Content -Path 'android\local.properties' -Encoding ASCII

    npm run sync
    Push-Location 'android'
    try {
      .\gradlew.bat assembleDebug --no-daemon
      $apk = Join-Path (Get-Location) 'app\build\outputs\apk\debug\app-debug.apk'
      if (Test-Path $apk) {
        "APK: $apk  ($([math]::Round((Get-Item $apk).Length/1MB,1)) MB)"
      } else {
        throw "构建结束但没有找到 app-debug.apk"
      }
    } finally { Pop-Location }
  } else {
    throw "android/ 不存在，先运行: npx cap add android"
  }
} finally { Pop-Location }
