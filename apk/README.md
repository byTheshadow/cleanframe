# 净帧 · 安卓包

网页版的专用副本 + Capacitor 外壳。**这份代码独立演进，改动不回流网页版。**

## 与网页版的关系

- 分叉点：`main@b61a39e`（`archive/web-final-2026-12-02`，网页版冻结提交）。
- `www/` 是 `index.html`、`css/`、`js/`、`assets/favicon.svg`、`assets/samples/` 的副本，初始状态与网页版逐字节相同。
- 刻意不复制 `assets/screenshots/`（1.9 MB，只有 README 用），也不复制 `tests/`、`tools/`、`server.mjs`。
- 网页版从此不再改动；移动端的问题在这里修，修完也不回写。

## 唯一的功能性差异：导出桥

网页版的导出是 `URL.createObjectURL` + `<a download>` + `click()`（见 `js/app.js` 的 `downloadBlob`）。Android WebView 没有 DownloadListener，这条路会静默失败——用户点「导出」什么也不会发生。

`www/js/native-download.js` 在文档捕获阶段拦下 blob 下载，改走 Capacitor：

```
blob → FileReader → base64 → Filesystem.writeFile(CACHE) → Share.share(系统分享面板)
```

插件用 `window.Capacitor.registerPlugin()` 直接调，不 import `@capacitor/*` 的 JS 包，所以**整个工程不需要打包器**，网页版那 6 个 ES Module 原样保留。

`www/index.html` 因此比网页版多一行：

```html
<script type="module" src="js/native-download.js"></script>
```

## 隐私口径与网页版的对齐

| 项 | 设置 | 原因 |
| --- | --- | --- |
| `android:allowBackup` | `false` | 默认的自动备份会把 WebView 的 LocalStorage（水印图层设置、上传的 Logo）同步到用户云盘，和网页版「数据只留在本机」的承诺直接冲突 |
| `INTERNET` 权限 | 保留 | 应用不发起任何网络请求，资源全部打在包里（`https://localhost` 由本地拦截提供）。删掉权限理论上更彻底，但那是本机无法验证的赌注，先留 |

## 工具链

| 项 | 版本 |
| --- | --- |
| Capacitor | 9.0.0（filesystem 9.0.0 / share 9.0.2） |
| JDK | 21（Temurin） |
| Gradle wrapper | 9.8.2 |
| Android Gradle Plugin | 9.4.1 |
| compileSdk / targetSdk | 37 |
| minSdk | 26 |
| 包名 / 应用名 | `com.bytheshadow.cleanframe` / 净帧 |

## 构建：以 GitHub Actions 为准

`.github/workflows/android.yml` 在推送 `apk/` 变更到 `feat/apk` 分支时构建，产物是 Actions 页面上的 artifact `cleanframe-debug-apk`（保留 30 天）。

```text
Actions → Android APK → 最近一次运行 → Artifacts → cleanframe-debug-apk
```

选 CI 而不是本机构建，是因为这台机器上：

- F: 盘小文件写入比 C: 慢约 200 倍（200 个文件 41.6 s vs 0.2 s），npm 与 Gradle 的缓存写在哪就直接决定构建要 7 分钟还是 1 小时；
- Gradle 从 Maven Central 拉 Kotlin 编译器时 TLS 握手被中断（`Remote host terminated the handshake`），同一主机用 node/curl 访问却正常，属于本机 Java 网络栈的问题。

CI 机器没有这两个毛病，网络也是正常带宽。

### 本机构建（备用）

`build.ps1` 把 JDK、SDK、Gradle 家目录都指向正确位置再构建。前提是本机能装上依赖：

```powershell
.\build.ps1
```

产物：`android/app/build/outputs/apk/debug/app-debug.apk`。

## 目录

```
apk/
├─ .github/workflows/android.yml   CI 构建（在仓库根）
├─ capacitor.config.json           appId / appName / webDir=www
├─ package.json / package-lock.json
├─ build.ps1                       本机构建脚本（备用）
├─ www/                            应用本体（网页版副本 + 导出桥 + 那行额外 script）
└─ android/                        Capacitor 生成的安卓工程（已提交）
```

`android/app/src/main/assets/public` 由 `cap sync` 生成，已被 Capacitor 的 `.gitignore` 排除。

## 待真机/模拟器验证

1. 导出单张图片 → 系统分享面板出现，能存到文件。
2. 导出 ZIP → 同上，文件名与网页版一致（含 `-clean` / `-watermark` 后缀）。
3. 选图：`<input type="file">` 能调起系统图片选择器，`multiple` 生效。
4. 上传 Logo（`logoInput`）能选中本地图片。
5. LocalStorage 中的水印图层设置在杀掉进程再打开后仍在。
6. 中文界面无乱码，底部操作栏不被系统手势条遮挡。

## 已知待办

- 分享面板被用户取消时目前静默（只写 console），后续应换成应用内提示。
- 导出失败时用 `window.alert` 兜底，属于调试期形态。
