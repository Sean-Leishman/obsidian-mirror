// Relay between a running Obsidian (via its Chromium debugging port) and browser clients.
// Serves the client, streams page changes over SSE, proxies app:// resources, and replays input.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const PORT = Number(process.env.PORT || 8484);
const HOST = process.env.HOST || '127.0.0.1';
const CDP = process.env.CDP || 'http://127.0.0.1:9333';
// Obsidian's own files are fixed while it runs, and the relay restarts with it: an address with this
// start id in it names one version of a file, which browsers can then keep (see /res/).
const BOOT = crypto.randomBytes(4).toString('hex');
const AGENT = fs.readFileSync(path.join(HERE, 'page-agent.js'), 'utf8').replace("const RES = '/res/';", `const RES = '/res/${BOOT}/';`);
// Input reaches Templater, i.e. shell commands, so every request needs this token's cookie.
const TOKEN = process.env.MIRROR_TOKEN || crypto.randomBytes(18).toString('base64url');
// Behind Traefik: its route logs the user in (SSO) and adds this header, which nothing else on the LAN has.
const PROXY_SECRET = process.env.MIRROR_PROXY_SECRET || '';

const clients = new Set();
let page = null;
// Obsidian's other windows (Settings opens in one), by target id; viewers show them as tabs.
const popouts = new Map();
let viewport = { width: 1280, height: 800 };
const run = Date.now();  // tells a viewer that reconnects that this is another relay

const broadcast = data => { for (const viewer of clients) viewer.write(`data: ${data}\n\n`); };

function connect(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, m => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
  const conn = { id: target.id, ws, send };
  const inject = () => send('Runtime.evaluate', { expression: AGENT }).catch(e => console.error('inject:', e.message));

  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id) { pending.get(m.id)?.(m); pending.delete(m.id); return; }
    // Each change says which window it is from; a viewer draws only the one it shows.
    if (m.method === 'Runtime.bindingCalled' && m.params.name === '__mirrorEmit') {
      // A snapshot makes new, blank canvases in the copy: their pictures are sent again.
      if (m.params.payload.startsWith('{"type":"snapshot"')) {
        for (const k of frames.keys()) if (k.startsWith(`${conn.id} `)) frames.delete(k);
        // A new window has its title by now, and Chromium does not say when it changes.
        if (conn !== page) followSoon();
      }
      // A view opened without input here (from the app, or by a slow plugin) still gets its picture at once.
      if (m.params.payload.includes('"tag":"canvas"')) { still = 0; wake?.(); }
      broadcast(`{"w":${JSON.stringify(conn.id)},"m":${m.params.payload}}`);
    }
    if (m.method === 'Page.loadEventFired') inject();
  };
  ws.onclose = () => {
    if (page === conn) page = null;
    // A closed window answers nothing; whoever waits must not wait forever.
    for (const answer of pending.values()) answer({ error: { message: 'window closed' } });
    pending.clear();
  };
  ws.onopen = async () => {
    // Sent together, not one after another's answer: a session runs its commands in order, and a
    // window still opening (Settings) answers each slowly.
    await Promise.all([
      send('Page.enable'),
      send('Runtime.enable'),
      send('Runtime.addBinding', { name: '__mirrorEmit' }),
      // Headless, the window starts at 1x1; size the page to the browser viewing it.
      send('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1, mobile: false }),
      send('Emulation.setFocusEmulationEnabled', { enabled: true }),
      inject(),
    ]).catch(() => {});
    console.log('attached to', target.url);
    if (page === conn) fontsCss().catch(() => {});  // ready before the first browser asks
  };
  return conn;
}

async function setViewport() {
  for (const c of [page, ...popouts.values()]) await c?.send('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1, mobile: false }).catch(() => {});
}

// The windows viewers can show, main first, named by their title less the vault and app name.
let windowsSent = '';
const windows = () => JSON.stringify({
  type: 'windows',
  list: [page, ...popouts.values()].filter(Boolean).map((c, i) => ({ id: c.id, title: !i ? 'Main' : c.title && c.title !== 'about:blank' ? c.title.split(' - ')[0] : 'Window' })),
});

// Opening a vault replaces the starter window with a new one, so keep following the main window.
async function follow() {
  try {
    const targets = (await (await fetch(`${CDP}/json`)).json()).filter(t => t.type === 'page');
    const main = targets.find(t => t.url.includes('/index.html')) || targets.find(t => t.url.includes('/starter.html'));
    if (main && main.id !== page?.id) {
      page?.ws.close();
      page = connect(main);
    }
    for (const t of targets) {
      // A main page is never a pop-out, even while a reload hides it as main for a moment.
      if (t.id === page?.id || t.url.includes('/index.html') || t.url.includes('/starter.html')) continue;
      if (!popouts.has(t.id)) popouts.set(t.id, connect(t));
      popouts.get(t.id).title = t.title;
    }
    for (const [id, c] of popouts) if (id === page?.id || !targets.some(t => t.id === id)) { c.ws.close(); popouts.delete(id); }
    const list = windows();
    if (list !== windowsSent) { windowsSent = list; broadcast(list); }
  } catch (e) {
    if (page) console.error('debugging port unreachable:', e.message);
    page = null;
  }
}
// One follow at a time, or two would each connect to a new window.
let following = Promise.resolve();
const followSoon = () => { following = following.then(follow); };
setInterval(followSoon, 1000);
followSoon();
// The browser says at once when a window opens or closes (Settings opens in one); the poll above
// is only the fallback.
async function watchTargets() {
  try {
    const ws = new WebSocket((await (await fetch(`${CDP}/json/version`)).json()).webSocketDebuggerUrl);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Target.setDiscoverTargets', params: { discover: true } }));
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.method?.startsWith('Target.target') && m.params.targetInfo?.type !== 'worker') followSoon();
    };
    ws.onclose = () => setTimeout(watchTargets, 1000);
  } catch { setTimeout(watchTargets, 1000); }
}
watchTargets();

// A canvas's picture (Graph view, PDFs) is not in the DOM. While one is on screen and someone is
// watching, its area is sent as an image whenever it changed: checked again at once while it
// changes, ten times a second for a second after, then once a second until input.
const frames = new Map();  // "<window> <canvas id>" -> the image last sent
let still = 0, wake = null;
async function canvasFrames() {
  let changed = false;
  for (const c of [page, ...popouts.values()]) {
    if (!c || !clients.size) continue;
    // A window that does not answer (one still opening, say) holds up no other.
    const ask = (method, params) => Promise.race([c.send(method, params), new Promise(r => setTimeout(r, 1000))]).catch(() => null);
    const list = (await ask('Runtime.evaluate', { expression: 'window.__mirror?.canvases?.()', returnByValue: true }))?.result?.value;
    for (const { id, x, y, w, h, ...at } of list || []) {
      const shot = await ask('Page.captureScreenshot', { format: 'webp', quality: 75, clip: { x, y, width: w, height: h, scale: 1 } });
      const key = `${c.id} ${id}`;
      if (!shot || frames.get(key) === shot.data) continue;
      frames.set(key, shot.data);
      changed = true;
      broadcast(JSON.stringify({ w: c.id, m: { type: 'pixels', id, src: `data:image/webp;base64,${shot.data}`, w, h, ...at } }));
    }
  }
  return changed;
}
(async () => {
  for (;;) {
    still = await canvasFrames() ? 0 : still + 1;
    await new Promise(r => { wake = r; setTimeout(r, !still ? 30 : still > 10 ? 1000 : 100); });
  }
})();

const TYPES = { css: 'text/css', js: 'text/javascript', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf' };

// Fetch an app:// resource from inside Obsidian's page, which is the only place that scheme resolves.
// Obsidian's own files (app://obsidian.md/) do not change while it runs, and fetching app.css from
// it takes ~800 ms, which every new window (Settings) would wait for: kept here, gzipped. Under this
// start's id browsers keep them for good, so a new window reuses the parsed app.css at once;
// otherwise (the tab icon) they revalidate with the ETag. Vault files are always asked for afresh.
const appFiles = new Map();  // url -> { type, etag, gz }
async function resource(url) {
  const expr = `fetch(${JSON.stringify(url)}).then(async r => {
    const b = new Uint8Array(await r.arrayBuffer()); let s = '';
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    return { status: r.status, type: r.headers.get('content-type'), b64: btoa(s) };
  })`;
  const r = await page.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'fetch failed');
  return r.result.value;
}

// Obsidian lays text out with the server's fonts, so the cursor, the selection and clicks are placed
// by those letter widths. The browser must draw with the same files, not whatever it has locally.
// id -> { type, gz() }; an id names one version of one file, so browsers may cache it for good.
const fontFiles = new Map();
// A Nerd Font is 14 MB a file (5 zipped), nearly all of it icons and optional letter shapes. fonttools' pyftsubset,
// where installed, makes two of it: the text (0.5 MB zipped), and the icons, which browsers fetch only for a page that
// shows one. It takes seconds, so the result is kept. HarfBuzz's hb-subset is faster but lost Iosevka's ligatures.
const PARTS = ['U+0-DFFF,U+F900-EFFFF', 'U+E000-F8FF,U+F0000-10FFFF'];
const SLIM = path.join(process.env.DATA || path.join(os.homedir(), '.cache/obsidian-mirror'), 'slim-fonts');
async function slim(file, id) {
  if (!/\.(ttf|otf)$/i.test(file) || fs.statSync(file).size < 2e6) return null;
  try {
    return await Promise.all(PARTS.map(async (range, i) => {
      const out = path.join(SLIM, `${id}-${i}.gz`), tmp = `${out}.${process.pid}`;
      if (fs.existsSync(out)) return out;
      fs.mkdirSync(SLIM, { recursive: true });
      await promisify(execFile)('pyftsubset', [file, `--unicodes=${range}`, `--output-file=${tmp}`]);
      fs.writeFileSync(tmp, zlib.gzipSync(fs.readFileSync(tmp)));
      fs.renameSync(tmp, out);
      return out;
    }));
  } catch { return null; }
}
// Obsidian names some 25 fonts, and each lookup holds up every viewer's input: done once per setting.
// A font installed later needs a restart of the relay.
let fonts = { names: null, css: '' };
const cssWeight = w => [100, 200, 300, 400, 500, 600, 700, 800, 900][[0, 40, 50, 80, 100, 180, 200, 205, 210].findIndex(x => w <= x)] ?? 900;
async function fontsCss() {
  const r = await page.send('Runtime.evaluate', { returnByValue: true, expression:
    `(s => ['--font-text', '--font-monospace', '--font-interface'].map(v => s.getPropertyValue(v)).join(','))(getComputedStyle(document.body))` });
  const asked = String(r.result.value);
  if (asked !== fonts.names) fonts = { names: asked, css: fontRules(asked) };
  return fonts.css;
}
async function fontRules(asked) {
  const names = new Set(asked.split(',').map(n => n.trim().replace(/^["']|["']$/g, '')).filter(Boolean));
  const rules = [];
  for (const name of names) {
    let out = '';
    try {
      out = execFileSync('fc-list', ['-f', '%{weight}|%{slant}|%{file}\n', `:family=${name.replace(/([-:,\\=])/g, '\\$1')}`], { encoding: 'utf8' });
    } catch { continue; }
    for (const line of out.split('\n').filter(Boolean)) {
      const [weight, slant, file] = line.split('|');
      const w = weight.match(/\d+/g).map(Number).map(cssWeight).join(' ');
      const id = crypto.createHash('sha1').update(`${file}:${fs.statSync(file).mtimeMs}`).digest('hex').slice(0, 16);
      const type = TYPES[path.extname(file).slice(1).toLowerCase()] || 'application/octet-stream', parts = await slim(file, id);
      const add = (key, gz, range) => {
        fontFiles.set(key, { type, gz });
        rules.push(`@font-face { font-family: ${JSON.stringify(name)}; src: url(/font/${key}); font-weight: ${w}; font-style: ${+slant > 0 ? 'italic' : 'normal'};${range} }`);
      };
      if (parts) parts.forEach((f, i) => add(`${id}_${i}`, () => fs.readFileSync(f), ` unicode-range: ${PARTS[i]};`));
      else {
        let gz;
        add(id, () => gz ??= zlib.gzipSync(fs.readFileSync(file)), '');
      }
    }
  }
  return rules.join('\n');
}

const cookieToken = req => /(?:^|;\s*)mt=([^;]+)/.exec(req.headers.cookie || '')?.[1];
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

const authorized = req => {
  const c = cookieToken(req), h = req.headers['x-mirror-proxy'];
  const viaProxy = PROXY_SECRET && typeof h === 'string' && same(h, PROXY_SECRET);
  return viaProxy || (c && same(c, TOKEN));
};

const INPUT = { mouse: 'Input.dispatchMouseEvent', key: 'Input.dispatchKeyEvent', text: 'Input.insertText' };

// Not awaited: CDP runs one session's commands in order, so events still land in order, and
// waiting for each to finish would cost a frame of Obsidian's (~16 ms) per event.
function dispatch(events, viewer) {
  // Input may change a canvas: look again soon.
  still = 0;
  wake?.();
  for (const { kind, seq, guessed, w, ...params } of events) {
    // To the window the viewer is showing.
    const target = popouts.get(w) ?? page;
    if (!target) return;
    if (INPUT[kind]) {
      // An input the viewer numbered is acked once the page has handled it (see hold and ack in
      // the agent): that is when the viewer can stop guessing what it did. Only a guessed one
      // holds the page's changes back for its ack; anything else is shown as soon as it happens.
      const agent = expression => target.send('Runtime.evaluate', { expression }).catch(() => {});
      const who = `${JSON.stringify(viewer)}, ${+seq}`;
      if (guessed) agent(`window.__mirror?.hold(${who})`);
      const done = target.send(INPUT[kind], params).catch(() => {});
      if (seq) done.then(() => agent(`window.__mirror?.ack(${who})`));
    } else if (kind === 'snapshot') {
      // A viewer switched to this window and needs all of it.
      target.send('Runtime.evaluate', { expression: 'window.__mirror && window.__mirror.snapshot()' }).catch(() => {});
    } else if (kind === 'scroll') {
      const { id, top, left } = params;
      target.send('Runtime.evaluate', { expression: `window.__mirror?.scrollTo(${+id}, ${+top}, ${+left}, ${JSON.stringify(viewer)})` }).catch(() => {});
    }
  }
}

// Input arrives over one WebSocket per viewer: a request per key would pay the login proxy's check
// and a round trip each, one after the other. Text frames only, each a JSON array of events.
function inputSocket(req, socket) {
  // The viewer's name for itself, which its acks are sent under.
  const viewer = String(new URL(req.url, 'http://x').searchParams.get('v') || '').slice(0, 32);
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  socket.on('error', () => socket.destroy());
  let buf = Buffer.alloc(0);
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const op = buf[0] & 0x0f, masked = buf[1] & 0x80;
      let len = buf[1] & 0x7f, at = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); at = 10; }
      const mask = masked ? buf.subarray(at, at + 4) : null;
      if (masked) at += 4;
      if (buf.length < at + len) return;
      const data = Buffer.from(buf.subarray(at, at + len));
      if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      buf = buf.subarray(at + len);
      if (op === 0x1) { try { dispatch(JSON.parse(data.toString()), viewer); } catch {} }
      else if (op === 0x8) { socket.end(Buffer.from([0x88, 0])); return; }
      else if (op === 0x9) socket.write(Buffer.concat([Buffer.from([0x8a, data.length]), data]));
    }
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    const t = url.searchParams.get('token');
    if (url.pathname === '/' && t && same(t, TOKEN)) {
      // SameSite=Strict keeps other sites from riding the cookie into /input.
      res.writeHead(303, { location: '/', 'set-cookie': `mt=${TOKEN}; HttpOnly; SameSite=Strict; Path=/` });
      return res.end();
    }
    if (!authorized(req)) {
      res.writeHead(401, { 'content-type': 'text/plain' });
      return res.end('Open the URL with ?token=… that the relay printed at startup.');
    }
    if (url.pathname === '/' || url.pathname === '/client.js' || url.pathname === '/gate.js') {
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      res.writeHead(200, { 'content-type': file.endsWith('.js') ? 'text/javascript' : 'text/html' });
      return res.end(fs.readFileSync(path.join(HERE, 'public', file)));
    }
    if (url.pathname === '/events') {
      // Snapshots are mostly CSS, and a pop-out window (Settings) repeats its opener's: compressed
      // with a window that reaches back past the last snapshot, a repeat costs almost nothing.
      // Browsers offer Brotli only over HTTPS (vault-live); gzip otherwise.
      const accepts = req.headers['accept-encoding'] || '';
      const encoding = /\bbr\b/.test(accepts) ? 'br' : /\bgzip\b/.test(accepts) ? 'gzip' : null;
      const z = encoding === 'br' ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_LGWIN]: 24 } })
        : encoding === 'gzip' ? zlib.createGzip({ level: 5 }) : null;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...(encoding && { 'content-encoding': encoding }) });
      z?.pipe(res);
      // Each message goes out whole at once, not when the compressor's buffer fills.
      const viewer = { write: data => { if (z) { z.write(data); z.flush(); } else res.write(data); } };
      clients.add(viewer);
      viewer.write(`data: ${JSON.stringify({ type: 'viewport', ...viewport, run })}\n\n`);
      viewer.write(`data: ${windowsSent || windows()}\n\n`);
      req.on('close', () => { clients.delete(viewer); z?.destroy(); });
      // A new viewer needs the whole page; everyone gets a fresh snapshot, which is harmless.
      page?.send('Runtime.evaluate', { expression: 'window.__mirror && window.__mirror.snapshot()' }).catch(() => {});
      return;
    }
    if (url.pathname === '/viewport' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { width, height } = JSON.parse(body);
      viewport = { width: Math.round(width), height: Math.round(height) };
      await setViewport();
      // One page, one size: every viewer draws it at this size, scaled to its own window.
      broadcast(JSON.stringify({ type: 'viewport', ...viewport }));
      return res.end();
    }
    if (url.pathname === '/stats' && req.method === 'POST') {
      // A viewer's report of how predictive typing went (see tally in the client), for diagnosis.
      let body = '';
      for await (const chunk of req) body += chunk;
      console.log('stats', body.slice(0, 2000));
      return res.end();
    }
    if (url.pathname === '/fonts.css' && page) {
      const css = await fontsCss();
      res.writeHead(200, { 'content-type': 'text/css' });
      return res.end(css);
    }
    const font = fontFiles.get(url.pathname.match(/^\/font\/(\w+)$/)?.[1]);
    if (font) {
      res.writeHead(200, { 'content-type': font.type, 'content-encoding': 'gzip', 'cache-control': 'private, max-age=31536000, immutable' });
      return res.end(font.gz());
    }
    const m = url.pathname.match(/^\/res\/(?:([0-9a-f]{8})\/)?(app|file)\/(.*)$/);
    if (m && page) {
      const target = `${m[2]}://${decodeURI(m[3])}${url.search}`;
      let f = appFiles.get(target);
      if (!f) {
        const r = await resource(target);
        const type = r.type || TYPES[path.extname(m[3]).slice(1).toLowerCase()] || 'application/octet-stream';
        const body = Buffer.from(r.b64, 'base64');
        if (r.status !== 200 || !target.startsWith('app://obsidian.md/')) {
          res.writeHead(r.status, { 'content-type': type });
          return res.end(body);
        }
        f = { type, etag: `"${crypto.createHash('sha1').update(body).digest('hex').slice(0, 16)}"`, gz: zlib.gzipSync(body) };
        appFiles.set(target, f);
      }
      if (req.headers['if-none-match'] === f.etag) return res.writeHead(304, { etag: f.etag }).end();
      const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
      res.writeHead(200, { 'content-type': f.type, 'cache-control': m[1] === BOOT ? 'private, max-age=31536000, immutable' : 'private, no-cache', etag: f.etag, ...(gzip && { 'content-encoding': 'gzip' }) });
      return res.end(gzip ? f.gz : zlib.gunzipSync(f.gz));
    }
    res.writeHead(404).end();
  } catch (e) {
    res.writeHead(502).end(String(e.message));
  }
});
server.on('upgrade', (req, socket) => {
  const origin = req.headers.origin;
  // Browsers let any site open a WebSocket to any host, with cookies: only this page's own origin may.
  const sameOrigin = !origin || new URL(origin).host === req.headers.host;
  if (new URL(req.url, 'http://x').pathname !== '/input' || !sameOrigin || !authorized(req)
      || req.headers.upgrade?.toLowerCase() !== 'websocket') {
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    return;
  }
  inputSocket(req, socket);
});
server.listen(PORT, HOST, () => console.log(`mirror on http://${HOST}:${PORT}/?token=${TOKEN}  (Obsidian debugging port: ${CDP})`));
