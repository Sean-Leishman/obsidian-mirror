// End-to-end check, run against a scratch copy of a vault (it creates a note).
// Genuine input into a VIEWER browser (headless Chromium, debugging port 9444) -> mirror client
// -> relay -> real Obsidian (port 9333). Prints per-key latency until the mirror shows the key.
// Usage: MIRROR_TOKEN=<relay token> node test/e2e.mjs
// REAL_PORT and RELAY point it at a scratch instance while the deployed one holds 9333 and 8484.
const REAL = Number(process.env.REAL_PORT || 9333);
const RELAY = process.env.RELAY || 'http://127.0.0.1:8484';
const cdp = async port => {
  const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const ws = new WebSocket(list.find(t => t.type === 'page' && (port !== REAL || t.url.includes('index.html'))).webSocketDebuggerUrl);
  let id = 0; const pending = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id) pending.get(m.id)?.(m); };
  await new Promise(r => ws.onopen = r);
  const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async x => (await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true })).result.result?.value;
  return { send, ev };
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const viewer = await cdp(9444), real = await cdp(REAL);
await viewer.send('Page.enable');
await viewer.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
await viewer.send('Page.navigate', { url: `${RELAY}/?token=${process.env.MIRROR_TOKEN}` });
await sleep(4000);
// The frame shown: each of Obsidian's windows has one.
const F = `document.querySelector('iframe:not(.behind)').contentDocument`;
console.log('viewer loaded:', await viewer.ev(`location.href + ' | ' + ${F}.querySelectorAll('*').length + ' elements'`));

const click = async (x, y) => { for (const type of ['mousePressed', 'mouseReleased']) await viewer.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); };
const center = async sel => viewer.ev(`(() => { const e = [...${F}.querySelectorAll('.nav-file-title')].find(e => e.innerText.trim() === ${JSON.stringify(sel)}); const r = e.getBoundingClientRect(); return {x: r.x + r.width/2, y: r.y + r.height/2}; })()`);
const active = () => real.ev(`app.workspace.getActiveFile()?.path`);
// A note left by an earlier run makes the rename in step 4 fail, which keeps the cursor in the title.
await real.ev(`(f => f && app.vault.delete(f))(app.vault.getAbstractFileByPath('01 Fleeting Notes/mirror-test.md'))`);

// 1. click a file in the mirror's file tree
const p = await center('Life Plan');
await click(p.x, p.y); await sleep(1500);
console.log('after clicking "Life Plan" in the mirror, real app shows:', await active());

// 2. the wheel scrolls the mirror at once, and the real app follows to the same place
const SC = `.workspace-leaf.mod-active .cm-scroller`;
const c = await center('CLAUDE');
await click(c.x, c.y); await sleep(1500);
const box = await viewer.ev(`(() => { const r = ${F}.querySelector('${SC}').getBoundingClientRect(); return {x: r.x + 200, y: r.y + 200}; })()`);
for (let i = 0; i < 10; i++) await viewer.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...box, deltaX: 0, deltaY: 120 });
await sleep(1000);
const tops = [await viewer.ev(`${F}.querySelector('${SC}').scrollTop`), await real.ev(`document.querySelector('${SC}').scrollTop`)];
console.log(`after wheel in the mirror, scrollTop mirror/real: ${tops.join(' / ')}`, tops[0] > 0 && tops[0] === tops[1] ? 'OK' : 'MISMATCH');
// and a click straight after it puts the cursor on the line pressed and selects nothing, though the page glides on
// and the pointer moves a pixel before the button goes up
const off = [];
await viewer.ev(`void document.getElementById('view').contentWindow.addEventListener('mousedown', e => { window.pressed = e.target.closest('.cm-line')?.textContent.trim(); }, true)`);
for (const d of [-90, 50, -70, 100, -40, 80, -110, 60, 90, -50]) {
  for (let i = 0; i < 8; i++) { viewer.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 700, y: 400, deltaX: 0, deltaY: d }); await sleep(16); }
  const button = (type, y) => viewer.send('Input.dispatchMouseEvent', { type, x: 700, y, button: 'left', buttons: 1, clickCount: 1 });
  await button('mousePressed', 400);
  await viewer.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 700, y: 400, deltaX: 0, deltaY: d }); await sleep(60);
  await button('mouseMoved', 401); await button('mouseReleased', 401); await sleep(700);
  const want = await viewer.ev('window.pressed');
  if (want) off.push(await real.ev(`(v => { if (!v.state.selection.main.empty) return 'selected'; const { doc } = v.state, plain = t => t.replace(/[^a-z0-9]/gi, ''), n = doc.lineAt(v.state.selection.main.head).number, want = plain(${JSON.stringify(want)}).slice(0, 10); for (let d = 0; d < 200; d++) for (const m of [n - d, n + d]) if (m > 0 && m <= doc.lines && plain(doc.line(m).text).includes(want)) return d; return 200; })(app.workspace.activeEditor.editor.cm)`));
}
console.log(`clicks straight after the wheel, lines off: ${off.join(' ')}`, off.length && off.every(n => n === 0) ? 'OK' : 'MISMATCH');

// 3. a keyboard shortcut: Ctrl+N (new note)
const key = async (k, code, vk, text = '', modifiers = 0) => {
  await viewer.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk, text, modifiers });
  await viewer.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers });
};
await key('n', 'KeyN', 78, '', 2); await sleep(1500);
const file = await active();
console.log('after Ctrl+N in the mirror, real app shows:', file);

// 4. type into the title, Enter to move into the body, then type and time each key until the MIRROR shows it
for (const ch of 'mirror-test') await key(ch, '', ch.toUpperCase().charCodeAt(0), ch);
await key('Enter', 'Enter', 13, '\r'); await sleep(800);
const mirrorText = () => viewer.ev(`(${F}.querySelector('.workspace-leaf.mod-active .cm-content') || {}).innerText || ''`);
const lat = [];
let typed = '';
for (const ch of 'Typed in a browser.') {
  const t0 = performance.now();
  await key(ch, '', ch === ' ' ? 32 : ch === '.' ? 190 : ch.toUpperCase().charCodeAt(0), ch);
  typed += ch;
  while (!(await mirrorText()).includes(typed)) { if (performance.now() - t0 > 3000) { console.log('TIMEOUT on', JSON.stringify(ch)); break; } }
  lat.push(performance.now() - t0);
}
for (let i = 0; i < 7; i++) await key('Backspace', 'Backspace', 8);
await sleep(2500);
lat.sort((a, b) => a - b);
console.log(`key -> visible in mirror: median ${lat[lat.length >> 1].toFixed(1)} ms, max ${lat.at(-1).toFixed(1)} ms over ${lat.length} keys`);
console.log('real app file now:', await active());
console.log('mirror editor text:', JSON.stringify(await mirrorText()));
// 5. Settings opens in a window of its own: the mirror shows it as a tab, and Escape closes it.
const gear = await viewer.ev(`(() => { const e = ${F}.querySelector('.lucide-settings').closest('.clickable-icon'), r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
await click(gear.x, gear.y); await sleep(2500);
const tabs = () => viewer.ev(`(t => t.hidden ? 'none' : [...t.children].map(b => b.textContent + (b.getAttribute('aria-selected') === 'true' ? '*' : '')).join(' | '))(document.getElementById('tabs'))`);
const settingsShown = await viewer.ev(`!!${F}.querySelector('.vertical-tab-content-container')`);
console.log(`after the gear in the mirror, tabs: ${await tabs()}; Settings in the copy: ${settingsShown}`);
// Switching tabs uses the copy each window keeps in the viewer: nothing waits on the network.
const switchTab = async (i, sel) => viewer.ev(`(async () => { const t0 = performance.now(); document.querySelectorAll('#tabs button')[${i}].click();
  while (!${F}.querySelector(${JSON.stringify(sel)})) await new Promise(r => setTimeout(r)); return Math.round(performance.now() - t0); })()`);
const toMain = await switchTab(0, '.nav-file-title'), onMain = await tabs();
const toSettings = await switchTab(1, '.vertical-tab-content-container'), onSettings = await tabs();
console.log(`switch to Main ${toMain} ms (tabs: ${onMain}), back to Settings ${toSettings} ms (tabs: ${onSettings})`);
await key('Escape', 'Escape', 27); await sleep(2500);
console.log(`after Escape, tabs: ${await tabs()}`);
// 6. A canvas (Graph view) has no picture in the DOM: the relay sends the area as an image, which
// the copy shows on the canvas.
await real.ev(`app.commands.executeCommandById('graph:open')`); await sleep(3000);
const picture = await viewer.ev(`(c => c ? c.style.backgroundImage.slice(0, 22) : 'no canvas')(${F}.querySelector('.view-content canvas'))`);
console.log(`Graph view canvas in the copy: ${picture}`, picture.startsWith('url("data:image/') ? 'OK' : 'MISSING');
await real.ev(`app.workspace.getLeavesOfType('graph').forEach(l => l.detach())`); await sleep(500);
// 7. Another window (here a bare request) takes the size. A resting mouse here leaves it there; moving it takes it back.
const size = () => real.ev(`innerWidth + 'x' + innerHeight`), mine = await size();
const move = x => viewer.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: 300 });
await move(600);
await viewer.ev(`fetch('/viewport', { method: 'POST', body: JSON.stringify({ width: 800, height: 600 }) }).then(() => 1)`);
await sleep(1200); const taken = await size();
await move(620); await move(640); await sleep(800); const back = await size();
console.log(`size: ${mine}, other window ${taken}, mouse moved here ${back}`, taken === '800x600' && back === mine ? 'OK' : 'WRONG');
const shot = await viewer.send('Page.captureScreenshot', { format: 'png' });
(await import('fs')).writeFileSync(process.env.SHOT || '/tmp/mirror-e2e.png', Buffer.from(shot.result.data, 'base64'));
process.exit(0);
