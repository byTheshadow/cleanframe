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

## 目录

```
apk/
├─ capacitor.config.json   appId=com.bytheshadow.cleanframe / appName=净帧 / webDir=www
├─ package.json            依赖与脚本（无需构建步骤）
├─ www/                    应用本体（网页版副本 + 导出桥 + 那行额外 script）
└─ android/                Capacitor 生成的安卓工程（cap add android 之后出现）
```

## 构建

工具链不装系统：JDK 解压在 `F:\github\cleanframe-xhs-starter\toolchain\jdk21`，只在本项目内用。

```powershell
$env:JAVA_HOME = 'F:\github\cleanframe-xhs-starter\toolchain\jdk21'
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$env:Path = "$env:JAVA_HOME\bin;$env:Path"

npm install          # 依赖（npm 缓存已指向工作区内的 .npm-cache）
npx cap add android  # 首次：生成安卓工程
npm run sync         # 把 www 打包进安卓工程
cd android; .\gradlew.bat assembleDebug
```

产物：`android/app/build/outputs/apk/debug/app-debug.apk`。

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
