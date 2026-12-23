// The front door (front.mjs): an Obsidian for each device, on one scratch vault. Starts its own.
// Usage: VAULT=<scratch vault> OBSIDIAN_PROFILE=<profile that knows it> OBSIDIAN_BIN=… node test/devices.mjs
// The vault needs a `.obsidian-phone` settings folder with vim off.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(process.env.TMP_DIR || os.tmpdir(), 'devices-')), PORT = 8487, PORTS = 9500, URL_ = `http://127.0.0.1:${PORT}`;
const front = spawn(process.execPath, [new URL('../front.mjs', import.meta.url).pathname], { stdio: ['ignore', 'pipe', 'inherit'],
  env: { ...process.env, PORT, HOST: '127.0.0.1', MIRROR_TOKEN: 'scratch', DATA, DEVICE_PORTS: PORTS, MAX_DEVICES: 2, IDLE_MINUTES: 0.1, PHONE_CONFIG: '.obsidian-phone' } });
let log = '';
front.stdout.on('data', d => { log += d; });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 15000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) { const v = await Promise.resolve().then(f).catch(() => null); if (v) return v; } return null; };
let failed = 0;
const check = (what, ok, got = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : ` ${JSON.stringify(got)}`}`); if (!ok) failed++; };
const started = () => (log.match(/started/g) || []).length;

const UA = { laptop: 'Mozilla/5.0 (X11; Linux x86_64) Firefox/155.0', phone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Mobile/15E148 Safari/604.1' };
class Device {
  constructor(ua, cookie = 'mt=scratch') { this.headers = { 'user-agent': ua, cookie }; }
  get = (p, o = {}) => fetch(URL_ + p, { redirect: 'manual', ...o, headers: this.headers });
  async open() {
    const r = await this.get('/'), id = /device=(\w+)/.exec(r.headers.get('set-cookie') || '')?.[1];
    if (id) this.headers.cookie += `; device=${id}`;
    if (r.ok) { this.tab = new AbortController(); (await this.get('/events', { signal: this.tab.signal })).body.pipeTo(new WritableStream()).catch(() => {}); }
    return r.status;
  }
  size = (width, height) => this.get('/viewport', { method: 'POST', body: JSON.stringify({ width, height }) });
}
const page = async (slot, expression) => {
  const t = (await (await fetch(`http://127.0.0.1:${PORTS + 2 * slot + 1}/json`)).json()).find(t => t.url.includes('/index.html'));
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, no) => { ws.onopen = r; ws.onerror = no; });
  const v = await new Promise(r => { ws.onmessage = e => r(JSON.parse(e.data).result?.result?.value); ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } })); });
  ws.close();
  return v;
};
const state = slot => page(slot, `app.workspace.layoutReady && ({ size: innerWidth + 'x' + innerHeight, phone: document.body.classList.contains('is-phone'), settings: app.vault.configDir, vim: app.vault.getConfig('vimMode') })`);
const open = (slot, file) => page(slot, `app.workspace.getLeaf().openFile(app.vault.getAbstractFileByPath(${JSON.stringify(file)}), { state: { mode: 'source' } }).then(() => app.workspace.getActiveFile().path)`);

try {
  await until(() => log.includes('mirror on'));
  // 1. Nothing starts for a stranger, nor for a request that is not the page.
  const stranger = new Device(UA.laptop, 'x=1');
  check('not logged in: refused', (await stranger.get('/')).status === 401 && (await stranger.get('/events')).status === 401);
  check('no device yet: only the page makes one', (await new Device(UA.laptop).get('/events')).status === 404 && started() === 0, log);

  // 2. Two devices, each with its own size, layout and note.
  const laptop = new Device(UA.laptop), phone = new Device(UA.phone);
  const t0 = Date.now();
  await laptop.open();
  await until(() => state(0));
  console.log(`     first Obsidian usable after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  await phone.open();
  // Before the phone has said its size: Obsidian picks phone or tablet as it loads.
  check('a phone starts in the phone layout', await until(async () => (await state(1))?.phone), await state(1).catch(() => null));
  await laptop.size(1440, 800); await phone.size(390, 664); await sleep(500);
  const [l, p] = [await state(0), await state(1)];
  check('the laptop has its size and the desktop layout', l.size === '1440x800' && !l.phone && l.vim, l);
  check("the phone has its size, the phone layout and the phones' settings", p.size === '390x664' && p.phone && p.settings === '.obsidian-phone' && !p.vim, p);
  await page(0, `(async () => { for (const n of ['dev-a.md', 'dev-b.md']) { const f = app.vault.getAbstractFileByPath(n); if (f) await app.vault.delete(f); await app.vault.create(n, 'start\\n'); } })()`);
  await until(() => page(1, `!!app.vault.getAbstractFileByPath('dev-b.md')`));
  await open(0, 'dev-a.md'); await open(1, 'dev-b.md');
  check('each has its own note open', await page(0, `app.workspace.getActiveFile().path`) === 'dev-a.md' && await page(1, `app.workspace.getActiveFile().path`) === 'dev-b.md');
  await open(1, 'dev-a.md');
  await page(0, `app.workspace.activeEditor.editor.replaceRange('from the laptop ', { line: 0, ch: 0 })`);
  check('an edit on the laptop shows on the phone', await until(() => page(1, `app.workspace.activeEditor.editor.getValue().startsWith('from the laptop')`), 6000));

  // 3. A second tab is the same device; a third device is turned away while both are in use.
  const tab = new Device(UA.laptop, laptop.headers.cookie);
  await tab.open();
  check('a second tab starts nothing', started() === 2, log);
  const other = new Device(UA.laptop);
  check('over the limit: told so', await other.open() === 503 && started() === 2);

  // 4. Gone for a while, a device's Obsidian stops; it comes back as it was.
  phone.tab.abort();
  check('a device that left: its Obsidian stops', await until(() => log.includes('stopped, 1 running'), 20000));
  check('one still open: it stays', !!(await state(0)));
  await phone.open(); await phone.size(390, 664);
  const again = await until(async () => { const s = await state(1); return s?.phone && s.size === '390x664' && s; });
  check('it comes back in the phone layout', again?.settings === '.obsidian-phone', again);
  await page(0, `Promise.all(['dev-a.md', 'dev-b.md'].map(n => app.vault.delete(app.vault.getAbstractFileByPath(n))))`);
} catch (e) { check(`no error: ${e.stack}`, false); }

// 5. Stopping the front door stops them all.
front.kill('SIGTERM');
await new Promise(r => front.once('exit', r));
const left = () => { try { return execFileSync('pgrep', ['-f', DATA]).toString().trim(); } catch { return ''; } };
check('stopped: no process left', await until(() => !left(), 3000), left());
fs.rmSync(DATA, { recursive: true, force: true });
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
