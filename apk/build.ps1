# 一键构建 debug APK（本机备用路径）。
#
# 常规出包走 .github/workflows/android.yml，不需要本机装任何东西。
# 只有想在本地编译时才用这个脚本，且需要：
#   - 一个 JDK 21（通过 JAVA_HOME 指定，或放在 toolchain/jdk21 下）
#   - Android SDK（默认 %LOCALAPPDATA%\Android\Sdk，可用 ANDROID_HOME 覆盖）
#
# 注意这台机器的两个已知故障，会让本机构建异常慢或直接失败：
#   - F: 盘小文件写入比 C: 慢约 200 倍，所以 Gradle 家目录必须放临时目录
#   - Gradle 到 Maven Central 的 TLS 握手可能被中断（Kotlin 编译器解析失败）

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not $env:JAVA_HOME) {
  $bundled = Get-ChildItem 'F:\github\cleanframe-xhs-starter\toolchain\jdk21' -Directory -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if ($bundled) { $env:JAVA_HOME = $bundled.FullName }
}
if (-not $env:JAVA_HOME -or -not (Test-Path (Join-Path $env:JAVA_HOME 'bin\java.exe'))) {
  throw "找不到 JDK 21：请设置 JAVA_HOME，或把 JDK 解压到 toolchain\jdk21 下。"
}

if (-not $env:ANDROID_HOME) { $env:ANDROID_HOME = Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
$env:GRADLE_USER_HOME = Join-Path $env:TEMP 'gradle-home'
$env:Path = "$env:JAVA_HOME\bin;$env:ANDROID_HOME\platform-tools;$env:Path"

if (-not (Test-Path $env:ANDROID_HOME)) { throw "Android SDK 不存在: $env:ANDROID_HOME" }

Push-Location $root
try {
  if (-not (Test-Path 'android')) {
    throw "android/ 不存在，先运行: npx cap add android"
  }

  # Gradle 需要知道 SDK 在哪
  "sdk.dir=" + ($env:ANDROID_HOME -replace '\\', '/') |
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
} finally { Pop-Location }
