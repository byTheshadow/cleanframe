/**
 * Verify both delivery forms of the web app in a real Chromium.
 *
 *   node tools/verify-standalone.mjs
 *
 * Case A: dist/cleanframe-standalone.html opened over file:// (double-click use)
 * Case B: index.html served over http (the normal site)
 *
 * Both must boot without console errors and accept photos through the file
 * input, which is the whole promise of the single-file build.
 *
 * Deliberately does NOT pass --allow-file-access-from-files: the point is to
 * reproduce what a user gets when they double-click the HTML file.
 *
 * Needs a Chromium that can start; the DSH Windows sandbox blocks the named
 * pipes its multi-process IPC needs, so this may require wider permissions.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, extname, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const outDir = join(root, 'dist', 'verify');
const standalone = join(root, 'dist', 'cleanframe-standalone.html');
const PHOTOS = [join(root, 'assets', 'samples', 'sample-01.jpg'), join(root, 'assets', 'samples', 'sample-02.jpg')];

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

async function runCase(client, label, url, standaloneMode) {
  client.errors = [];
  const results = [];
  const check = (name, pass, detail) => results.push({ name, pass, detail });

  const evaluate = async (expression) => {
    const out = await client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.text || 'evaluate failed');
    return out.result.value;
  };

  const waitFor = async (what, probe, done, timeout = 20000) => {
    const started = Date.now();
    for (;;) {
      const value = await probe();
      if (done ? done(value) : value) return value;
      if (Date.now() - started > timeout) throw new Error(`timeout waiting for ${what}`);
      await sleep(150);
    }
  };

  await client.send('Page.navigate', { url });
  await waitFor('page load', () => evaluate('document.readyState === "complete"'));

  const boot = await evaluate(`(function () {
    var demo = document.getElementById('loadDemoButton');
    return {
      hasInput: !!document.getElementById('fileInput'),
      workspaceHidden: document.getElementById('workspaceView').hidden,
      icons: document.querySelectorAll('svg use').length,
      moduleScripts: document.querySelectorAll('script[type="module"]').length,
      demoDisplay: demo ? getComputedStyle(demo).display : 'missing',
      styles: document.styleSheets.length
    };
  })()`);
  check('page structure present', boot.hasInput, JSON.stringify(boot));
  check('workspace starts hidden', boot.workspaceHidden === true, JSON.stringify(boot));
  check('inline icon sprite rendered', boot.icons > 20, String(boot.icons));
  check('stylesheet applied', boot.styles > 0, String(boot.styles));
  if (standaloneMode) {
    check('no module script in standalone', boot.moduleScripts === 0, JSON.stringify(boot));
    check('demo button hidden on file://', boot.demoDisplay === 'none', JSON.stringify(boot));
  } else {
    check('site keeps its module script', boot.moduleScripts === 1, JSON.stringify(boot));
    check('site still shows the demo button', boot.demoDisplay !== 'none', JSON.stringify(boot));
  }

  const { root: docRoot } = await client.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await client.send('DOM.querySelector', { nodeId: docRoot.nodeId, selector: '#fileInput' });
  await client.send('DOM.setFileInputFiles', { files: PHOTOS, nodeId });
  await sleep(300);
  await evaluate(`document.getElementById('fileInput').dispatchEvent(new Event('change', { bubbles: true }))`);

  const opened = await waitFor('workspace opened', async () =>
    evaluate(`(function () {
      var workspace = document.getElementById('workspaceView');
      return {
        workspaceVisible: workspace ? !workspace.hidden : false,
        stageHasSrc: !!document.getElementById('stageImage').src
      };
    })()`)
  );
  check('photos open the workspace', opened.workspaceVisible === true, JSON.stringify(opened));

  const rendered = await waitFor(
    'preview rendered',
    () => evaluate(`!!document.getElementById('stageImage').src`),
    Boolean,
    20000
  ).catch(() => false);
  check('stage preview rendered', rendered === true, String(rendered));

  const shot = await client.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(join(outDir, `${standaloneMode ? 'standalone' : 'site'}.png`), Buffer.from(shot.data, 'base64'));

  check('no console errors', client.errors.length === 0, client.errors.join(' | '));
  return { label, results };
}

async function main() {
  if (!existsSync(standalone)) throw new Error('dist/cleanframe-standalone.html is missing; run tools/build-standalone.mjs first');
  await mkdir(outDir, { recursive: true });

  const httpPort = await freePort();
  const debugPort = await freePort();
  const userDataDir = await mkdtemp(join(tmpdir(), 'cf-standalone-'));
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
  };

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
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const cases = [
      await runCase(client, 'file:// standalone', pathToFileURL(resolve(standalone)).href, true),
      await runCase(client, 'http:// site', `http://127.0.0.1:${httpPort}/index.html`, false),
    ];

    let failed = 0;
    for (const result of cases) {
      console.log(`\n${result.label}`);
      for (const entry of result.results) {
        console.log(`  ${entry.pass ? 'ok  ' : 'FAIL'} ${entry.name}${entry.pass ? '' : '   ' + (entry.detail || '')}`);
        if (!entry.pass) failed += 1;
      }
    }
    const total = cases.reduce((sum, item) => sum + item.results.length, 0);
    console.log(`\n${total - failed}/${total} checks passed`);
    console.log(`screenshots in ${outDir}`);
    if (failed) process.exitCode = 1;
  } finally {
    await cleanup();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
