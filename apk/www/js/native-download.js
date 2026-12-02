/**
 * 安卓导出桥（零依赖，无打包器）。
 *
 * 网页版的导出走 `URL.createObjectURL` + `<a download>` + `click()`（见 js/app.js 的
 * downloadBlob）。Android WebView 默认没有 DownloadListener，这条路径会静默失败。
 * 这里在文档捕获阶段拦下 blob 下载，改走 Capacitor 原生插件：
 *
 *   blob → base64 → Filesystem.writeFile(Cache) → Share.share(系统分享面板)
 *
 * 插件通过 window.Capacitor.registerPlugin 调用，不 import @capacitor/* 的 JS 包，
 * 因此不需要打包器；原生侧仍需要 npm 安装对应插件并由 cap sync 完成注册。
 *
 * 只存在于 apk/www 这份副本，不回流网页版源码。
 */
(function () {
  'use strict';

  const cap = window.Capacitor;
  if (!cap || typeof cap.registerPlugin !== 'function') {
    console.warn('[native-download] 未检测到 Capacitor 运行时，保持浏览器下载行为');
    return;
  }

  const Filesystem = cap.registerPlugin('Filesystem');
  const Share = cap.registerPlugin('Share');

  const EXPORT_DIR = 'exports';

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = function () {
        const text = String(reader.result || '');
        const comma = text.indexOf(',');
        resolve(comma === -1 ? '' : text.slice(comma + 1));
      };
      reader.onerror = function () {
        reject(reader.error || new Error('读取导出内容失败'));
      };
      reader.readAsDataURL(blob);
    });
  }

  function safeName(name) {
    const cleaned = String(name || '')
      .replace(/[\\/:*?"<>|]+/g, '_')
      .trim();
    return cleaned || 'cleanframe-export';
  }

  function deliver(blobUrl, filename) {
    return fetch(blobUrl)
      .then(function (response) {
        return response.blob();
      })
      .then(blobToBase64)
      .then(function (data) {
        const path = EXPORT_DIR + '/' + safeName(filename);
        return Filesystem.writeFile({
          path: path,
          data: data,
          directory: 'CACHE',
          recursive: true,
        }).then(function () {
          return Filesystem.getUri({ path: path, directory: 'CACHE' });
        });
      })
      .then(function (result) {
        return Share.share({
          title: String(filename),
          url: result.uri,
          dialogTitle: '保存或分享',
        });
      });
  }

  document.addEventListener(
    'click',
    function (event) {
      const target = event.target;
      if (!(target instanceof Element)) return;

      const link = target.closest('a[download]');
      if (!link) return;

      const href = link.getAttribute('href') || '';
      if (href.indexOf('blob:') !== 0) return;

      event.preventDefault();
      event.stopImmediatePropagation();

      const filename = link.getAttribute('download') || 'cleanframe-export';
      deliver(href, filename).catch(function (error) {
        console.error('[native-download] 导出失败', error);
        window.alert('导出失败：' + (error && error.message ? error.message : '未知原因'));
      });
    },
    true,
  );
})();
