// One address, an Obsidian for each device: phone and laptop keep their own size, layout and open notes, on
// the same vault. A device is a browser, known by a cookie; its tabs share one Obsidian. Each device gets the
// ordinary launch-obsidian.sh and relay.mjs, started when it opens the page and stopped once it has been gone
// for a while; this passes its requests on to them.
//
//   VAULT=… OBSIDIAN_BIN=… node front.mjs
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { TOKEN, authorized, cookie, turnedAway } from './auth.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const PORT = Number(process.env.PORT || 8484);
const HOST = process.env.HOST || '127.0.0.1';
const MAX = Number(process.env.MAX_DEVICES || 3);  // running at once: about 500 MB each
const IDLE = Number(process.env.IDLE_MINUTES || 30) * 60e3;
// The settings folder phones use in the vault. Unset, they share the desktops'.
const PHONE_CONFIG = process.env.PHONE_CONFIG || '';
const PORTS = Number(process.env.DEVICE_PORTS || 9400);  // two for each running device, from here up
const DATA = process.env.DATA || path.join(os.homedir(), '.local/share/obsidian-mirror');
// What a new device starts from: a profile where the vault is known, trusted and given its settings folder.
// Never run itself. Without one, Obsidian asks each new device whether to trust the vault's plugins.
const TEMPLATE = process.env.OBSIDIAN_PROFILE || path.join(DATA, 'profile');
const DEVICES = path.join(DATA, 'devices');
const KEEP = 12;  // profiles of devices, the longest unused dropped first

const running = new Map();  // device id -> { slot, phone, children, open, seen, up }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const alive = p => p.exitCode === null && p.signalCode === null;

function profileOf(id) {
  const dir = path.join(DEVICES, id);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(DEVICES, { recursive: true });
    const old = fs.readdirSync(DEVICES).filter(d => !running.has(d)).map(d => [fs.statSync(path.join(DEVICES, d)).mtimeMs, d]).sort((a, b) => b[0] - a[0]);
    for (const [, d] of old.slice(KEEP - 1)) fs.rmSync(path.join(DEVICES, d), { recursive: true });
    if (fs.existsSync(TEMPLATE)) fs.cpSync(TEMPLATE, dir, { recursive: true, filter: f => !path.basename(f).startsWith('Singleton') });
    else fs.mkdirSync(dir);
  }
  fs.utimesSync(dir, new Date(), new Date());
  return dir;
}

async function start(id, phone) {
  if (running.size >= MAX) {
    const gone = [...running].filter(([, d]) => !d.open && !d.stopping).sort((a, b) => a[1].seen - b[1].seen)[0];
    if (!gone) throw new Error(`All ${MAX} Obsidians are in use by other devices. Close the mirror on one of them.`);
    await stop(gone[0]);
    if (running.has(id)) return running.get(id);
  }
  const used = new Set([...running.values()].map(d => d.slot));
  let slot = 0;
  while (used.has(slot)) slot++;
  const port = PORTS + 2 * slot, cdp = port + 1;
  const d = { slot, port, phone, open: 0, seen: Date.now() };
  running.set(id, d);
  const child = (file, args, env) => {
    const p = spawn(file, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'inherit', 'inherit'] });
    p.once('exit', () => { if (!d.stopping) stop(id); });  // one without the other is of no use: the next request starts both
    return p;
  };
  const obsidian = child(path.join(HERE, 'launch-obsidian.sh'), [process.env.VAULT], { CDP_PORT: cdp, OBSIDIAN_PROFILE: profileOf(id) });
  const relay = child(process.execPath, [path.join(HERE, 'relay.mjs')], { PORT: port, HOST: '127.0.0.1', CDP: `http://127.0.0.1:${cdp}`, MIRROR_TOKEN: TOKEN, PHONE: phone ? '1' : '' });
  d.children = [obsidian, relay];
  console.log(`device ${id.slice(0, 6)} (${phone ? 'phone' : 'desktop'}): started, ${running.size} of ${MAX} running`);
  if (phone) phoneLayout(cdp, d).catch(() => {});
  d.up = (async () => {
    for (let i = 0; i < 100 && !d.stopping; i++) {
      const ok = await new Promise(r => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); });
      if (ok) return;
      await sleep(50);
    }
    throw new Error('The relay did not start.');
  })();
  d.up.catch(() => {});
  return d;
}

function stop(id) {
  const d = running.get(id);
  if (!d) return;
  // Obsidian saves and leaves on SIGTERM; its helper processes go with it.
  return d.stopping ??= (async () => {
    for (const p of d.children) p.kill('SIGTERM');
    for (let i = 0; i < 100 && d.children.some(alive); i++) await sleep(50);
    for (const p of d.children) if (alive(p)) p.kill('SIGKILL');
    running.delete(id);
    console.log(`device ${id.slice(0, 6)}: stopped, ${running.size} running`);
  })();
}

// Obsidian's own phone layout, by the switch its developer docs give for trying plugins (it reloads the page and
// is kept in the profile), and the phones' own settings folder, as Settings → Files and links would set it.
// It picks phone or tablet by its size as it loads, so not before the relay has given it a phone's.
async function phoneLayout(cdp, d) {
  for (let i = 0; i < 300 && !d.stopping; i++, await sleep(100)) {
    const t = await fetch(`http://127.0.0.1:${cdp}/json`).then(r => r.json()).then(l => l.find(t => t.type === 'page' && t.url.includes('/index.html'))).catch(() => null);
    if (!t) continue;
    const ws = new WebSocket(t.webSocketDebuggerUrl);
    const done = await new Promise(r => {
      ws.onmessage = e => r(JSON.parse(e.data).result?.result?.value);
      ws.onerror = ws.onclose = () => r(false);
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { returnByValue: true, expression: `(folder => {
        if (!window.app?.appId || !document.body || Math.min(innerWidth, innerHeight) >= 600) return 'later';
        const is = document.body.classList;
        if (is.contains('is-phone')) return 'done';
        if (folder) localStorage.setItem(app.appId + '-config', folder);
        if (is.contains('is-mobile')) location.reload(); else app.emulateMobile(true);
        return 'reloading';
      })(${JSON.stringify(PHONE_CONFIG)})` } }));
    });
    ws.close();
    if (done === 'done') return;
    if (done === 'reloading') await sleep(1500);
  }
}

async function deviceFor(req, id) {
  const d = running.get(id);
  if (d?.stopping) { await d.stopping; return deviceFor(req, id); }
  const at = d ?? await start(id, /iPhone|Android.*Mobile/.test(req.headers['user-agent'] || ''));
  at.seen = Date.now();
  await at.up;
  return at;
}

const server = http.createServer(async (req, res) => {
  try {
    if (turnedAway(req, res)) return;
    let id = /^[0-9a-f]{16}$/.exec(cookie(req, 'device') || '')?.[0];
    if (!id) {
      // Only the page itself makes a new device: a request without the cookie must not start an Obsidian.
      if (new URL(req.url, 'http://x').pathname !== '/') return res.writeHead(404).end();
      id = crypto.randomBytes(8).toString('hex');
      res.setHeader('set-cookie', `device=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`);
    }
    const d = await deviceFor(req, id);
    const to = http.request({ host: '127.0.0.1', port: d.port, method: req.method, path: req.url, headers: req.headers }, r => {
      res.writeHead(r.statusCode, r.headers);
      res.flushHeaders();
      r.pipe(res);
    });
    // The stream of changes stays open for as long as a tab does.
    d.open++;
    res.once('close', () => { d.open--; d.seen = Date.now(); to.destroy(); });
    to.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(to);
  } catch (e) {
    if (!res.headersSent) res.writeHead(503, { 'content-type': 'text/plain' });
    res.end(String(e.message));
  }
});
// The relay checks the origin; here only that it is a device already known, and logged in.
server.on('upgrade', async (req, socket, head) => {
  socket.on('error', () => socket.destroy());
  const id = cookie(req, 'device');
  if (!authorized(req) || !running.has(id)) return socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  const d = await deviceFor(req, id).catch(() => null);
  if (!d) return socket.destroy();
  const to = net.connect(d.port, '127.0.0.1', () => {
    to.write(`${req.method} ${req.url} HTTP/1.1\r\n${req.rawHeaders.map((h, i) => h + (i % 2 ? '\r\n' : ': ')).join('')}\r\n`);
    to.write(head);
    to.pipe(socket).pipe(to);
  });
  for (const s of [socket, to]) s.setNoDelay(true);
  to.on('error', () => socket.destroy());
  socket.on('close', () => to.destroy());
});
setInterval(() => { for (const [id, d] of running) if (!d.open && Date.now() - d.seen > IDLE) stop(id); }, Math.min(IDLE / 2, 30e3));
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, async () => { await Promise.all([...running.keys()].map(stop)); process.exit(0); });
server.listen(PORT, HOST, () => console.log(`mirror on http://${HOST}:${PORT}/?token=${TOKEN}  (an Obsidian for each device, ${MAX} at most)`));
