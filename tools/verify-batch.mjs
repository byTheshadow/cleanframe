/**
 * Verify the web app's batch features end to end in a real Chromium.
 *
 *   node tools/verify-batch.mjs
 *
 * Flow under test (one pass, because the steps feed each other):
 *   load 3 photos -> select all -> clean metadata -> batch rename -> export ZIP
 *   -> download the current photo
 *
 * The ZIP is parsed afterwards: entry names prove the rename, the "-clean"
 * suffix proves the clean ran, and the entry bytes must start with FFD8 and
 * contain no "Exif" marker, which proves the metadata is really gone.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, mkdir, mkdtemp, rm, readdir, stat } from 'node:fs/promises';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const PHOTOS = ['sample-01.jpg', 'sample-02.jpg', 'sample-03.jpg'].map((name) => join(root, 'assets', 'samples', name));
const BASE_NAME = 'trip';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function chromePath() {
  return process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
}

async function freePort() {
  const probe = createServer();
  await new Promise((done) => probe.listen(0, '127.0.0.1', done));
  const { port } = probe.address();
  await new Promise((done) => probe.close(done));
  return port;
}

function startServer(port) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/favicon.ico') {
        res.writeHead(204).end();
        return;
      }
      const rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname).replace(/^\/+/, '');
      const file = join(root, rel);
      if (!file.startsWith(root)) {
        res.writeHead(403).end('forbidden');
        return;
      }
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  return new Promise((done) => server.listen(port, '127.0.0.1', () => done(server)));
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.errors = [];
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve: ok, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message));
        else ok(message.result);
        return;
      }
      if (message.method === 'Runtime.exceptionThrown') {
        this.errors.push(message.params.exceptionDetails.text || 'exception');
      }
      if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
        this.errors.push(message.params.entry.text);
      }
      if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
        this.errors.push(message.params.args.map((arg) => arg.value || arg.description).join(' '));
      }
    });
  }

  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((ok, no) => {
      ws.addEventListener('open', ok, { once: true });
      ws.addEventListener('error', no, { once: true });
    });
    return new CDP(ws);
  }

  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((ok, no) => {
      this.pending.set(id, { resolve: ok, reject: no });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.ws.close();
  }
}

/** Minimal ZIP32 reader: enough for what zip.js writes (store method). */
function readZipEntries(buffer) {
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error('no end-of-central-directory record');

  const count = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error('bad central directory entry');
    const method = buffer.readUInt16LE(cursor + 10);
    const size = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('bad local header');
    const localName = buffer.readUInt16LE(localOffset + 26);
    const localExtra = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localName + localExtra;
    entries.push({ name, method, size, data: buffer.subarray(dataStart, dataStart + size) });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

async function main() {
  const httpPort = await freePort();
  const debugPort = await freePort();
  const downloadDir = await mkdtemp(join(tmpdir(), 'cf-batch-dl-'));
  const userDataDir = await mkdtemp(join(tmpdir(), 'cf-batch-'));
  const server = await startServer(httpPort);
  const child = spawn(
    chromePath(),
    [
      '--headless=new',
      '--disable-gpu',
      '--disable-breakpad',
      '--disable-crash-reporter',
      '--no-first-run',
      '--no-default-browser-check',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  let client;
  const cleanup = async () => {
    try {
      if (client) client.close();
    } catch {
      /* ignore */
    }
    child.kill();
    server.close();
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    await rm(downloadDir, { recursive: true, force: true }).catch(() => {});
  };

  const results = [];
  const check = (name, pass, detail) => results.push({ name, pass, detail });

  try {
    let target;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      try {
        const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        const targets = await response.json();
        target = targets.find((entry) => entry.type === 'page' && entry.webSocketDebuggerUrl);
        if (target) break;
      } catch {
        /* not up yet */
      }
      await sleep(150);
    }
    if (!target) throw new Error('Chromium DevTools endpoint never came up');

    client = await CDP.connect(target.webSocketDebuggerUrl);
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Log.enable');
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 960,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await client.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir });

    const evaluate = async (expression) => {
      const out = await client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (out.exceptionDetails) throw new Error(out.exceptionDetails.text || 'evaluate failed');
      return out.result.value;
    };

    const waitFor = async (what, probe, done, timeout = 25000) => {
      const started = Date.now();
      for (;;) {
        const value = await probe();
        if (done ? done(value) : value) return value;
        if (Date.now() - started > timeout) throw new Error(`timeout waiting for ${what}`);
        await sleep(150);
      }
    };

    const waitForFile = async (what, pattern, timeout = 30000) => {
      const started = Date.now();
      for (;;) {
        const names = (await readdir(downloadDir)).filter((name) => pattern.test(name));
        if (names.length) {
          const file = join(downloadDir, names[0]);
          const first = await stat(file).catch(() => null);
          await sleep(200);
          const second = await stat(file).catch(() => null);
          if (first && second && first.size > 0 && first.size === second.size) return file;
        }
        if (Date.now() - started > timeout) throw new Error(`timeout waiting for ${what}`);
        await sleep(200);
      }
    };

    await client.send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/index.html` });
    await waitFor('page load', () => evaluate('document.readyState === "complete"'));
    await evaluate('window.confirm = () => true');

    // 1. Load three real photos through the file input.
    const { root: docRoot } = await client.send('DOM.getDocument', { depth: -1 });
    const { nodeId } = await client.send('DOM.querySelector', { nodeId: docRoot.nodeId, selector: '#fileInput' });
    await client.send('DOM.setFileInputFiles', { files: PHOTOS, nodeId });
    await sleep(300);
    await evaluate(`document.getElementById('fileInput').dispatchEvent(new Event('change', { bubbles: true }))`);
    const loaded = await waitFor('photos loaded', () =>
      evaluate(`(function () {
        var list = document.getElementById('fileList');
        return { cards: list ? list.children.length : 0, workspace: !document.getElementById('workspaceView').hidden };
      })()`)
    );
    check('three photos loaded', loaded.cards === 3, JSON.stringify(loaded));

    // 2. Select all — every batch action needs a selection.
    await evaluate(`(function () {
      var box = document.getElementById('selectAllCheckbox');
      if (!box.checked) box.click();
      return box.checked;
    })()`);
    const selected = await waitFor('selection applied', () =>
      evaluate(`({ zip: !document.getElementById('zipButton').disabled, rename: !document.getElementById('renameButton').disabled })`)
    );
    check('select-all enables batch actions', selected.zip && selected.rename, JSON.stringify(selected));

    // 3. Clean metadata for the whole selection.
    await evaluate(`document.getElementById('applyCleanButton').click()`);
    await sleep(400);
    await waitFor('clean job finished', () => evaluate(`document.getElementById('jobToast').hidden === true`), null, 60000);
    const afterClean = await evaluate(`(function () {
      var text = document.body.innerText;
      return { headline: document.getElementById('cleanHeadline').textContent, mentionsClean: text.indexOf('已清理') !== -1 };
    })()`);
    check('clean completes without errors', afterClean.mentionsClean === true, JSON.stringify(afterClean));

    // 4. Batch rename via the dialog.
    await evaluate(`document.getElementById('renameButton').click()`);
    await waitFor('rename dialog open', () => evaluate(`document.getElementById('renameDialog').open === true`));
    await evaluate(`(function () {
      var base = document.getElementById('renameBase');
      base.value = ${JSON.stringify(BASE_NAME)};
      base.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await waitFor('rename preview ready', () => evaluate(`document.getElementById('applyRenameButton').disabled === false`));
    const preview = await evaluate(`document.getElementById('renamePreview').innerText`);
    check('rename preview lists new names', preview.indexOf(BASE_NAME) !== -1, preview.replace(/\n/g, ' | ').slice(0, 120));
    await evaluate(`document.getElementById('applyRenameButton').click()`);
    await waitFor('rename applied', () => evaluate(`document.getElementById('renameDialog').open === false`));
    const names = await evaluate(`Array.from(document.querySelectorAll('#fileList .file-name, #fileList strong')).map(function (n) { return n.textContent; })`);
    check('library shows renamed files', names.some((name) => name.indexOf(BASE_NAME) !== -1), JSON.stringify(names).slice(0, 200));

    // Verify the collage editor keeps independent settings and can export.
    await evaluate(`document.getElementById('collageButton').click()`);
    await waitFor('collage editor open', () => evaluate(`document.getElementById('collageDialog').open`));
    const collage = await evaluate(`(function () {
      const scale = document.getElementById('collageScale');
      const item = document.getElementById('collageItem');
      scale.value = '150'; scale.dispatchEvent(new Event('input', { bubbles: true }));
      item.value = '1'; item.dispatchEvent(new Event('change', { bubbles: true }));
      const second = scale.value;
      item.value = '0'; item.dispatchEvent(new Event('change', { bubbles: true }));
      return { first: scale.value, second, width: document.getElementById('collageCanvas').width };
    })()`);
    check('collage keeps per-image sizing', collage.first === '150' && collage.second === '100' && collage.width > 0, JSON.stringify(collage));
    await evaluate(`document.getElementById('collageDownload').click()`);
    const collageFile = await waitForFile('collage PNG', /collage\.png$/i);
    const collageBytes = await readFile(collageFile);
    check('collage exports a real PNG', collageBytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])));
    await evaluate(`document.getElementById('collageClose').click()`);

    // 5. Export the selection as ZIP.
    await evaluate(`document.getElementById('zipButton').click()`);
    const zipFile = await waitForFile('zip download', /\.zip$/i);
    const zipBuffer = await readFile(zipFile);
    const entries = readZipEntries(zipBuffer);
    check('zip contains every selected photo', entries.length === 3, `entries: ${entries.map((e) => e.name).join(', ')}`);
    check(
      'zip entry names carry the rename and the clean suffix',
      entries.every((entry) => new RegExp(`^${BASE_NAME}-\\d{2}-clean\\.jpg$`).test(entry.name)),
      entries.map((entry) => entry.name).join(', ')
    );
    const stripped = entries.every((entry) => {
      const head = entry.data.subarray(0, 2);
      const text = entry.data.toString('latin1');
      return head[0] === 0xff && head[1] === 0xd8 && text.indexOf('Exif') === -1;
    });
    check('zip entries are JPEGs with no Exif marker', stripped, entries.map((entry) => `${entry.name}:${entry.method}:${entry.size}`).join(', '));

    // 6. Single-photo download still works alongside the batch export.
    await evaluate(`document.getElementById('downloadCurrentButton').click()`);
    const jpgFile = await waitForFile('single download', /\.jpe?g$/i);
    const jpg = await readFile(jpgFile);
    check('single download produces a JPEG', jpg[0] === 0xff && jpg[1] === 0xd8, `${jpgFile.split(/[\\/]/).pop()} ${jpg.length} bytes`);

    check('no console errors', client.errors.length === 0, client.errors.join(' | '));

    const shot = await client.send('Page.captureScreenshot', { format: 'png' });
    await mkdir(join(root, 'dist', 'verify'), { recursive: true });
    await (await import('node:fs/promises')).writeFile(join(root, 'dist', 'verify', 'batch.png'), Buffer.from(shot.data, 'base64'));
  } finally {
    await cleanup();
  }

  const failed = results.filter((entry) => !entry.pass).length;
  for (const entry of results) {
    console.log(`  ${entry.pass ? 'ok  ' : 'FAIL'} ${entry.name}${entry.pass ? '' : '   ' + (entry.detail || '')}`);
  }
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
