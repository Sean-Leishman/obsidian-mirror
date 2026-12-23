// Predictive typing, end to end, against a scratch copy of a vault (it writes a note).
// Real keys into a VIEWER browser (headless Chromium, debugging port 9444) -> mirror client ->
// relay -> real Obsidian. Run the relay behind a delay (40 ms round trip) for the times to mean
// anything. Usage: MIRROR_TOKEN=<relay token> REAL_PORT=9335 RELAY=http://127.0.0.1:8486 node test/predict.mjs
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
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

// A note to type into, open in the real app, the cursor at the end of its first line.
const PATH = '01 Fleeting Notes/predict-test.md';
await real.ev(`(async () => {
  const old = app.vault.getAbstractFileByPath(${JSON.stringify(PATH)});
  if (old) await app.vault.delete(old);
  const f = await app.vault.create(${JSON.stringify(PATH)}, 'one two three\\n\\nlast line\\n');
  await app.workspace.getLeaf().openFile(f);
  const v = app.workspace.activeEditor.editor.cm;
  v.focus();
  v.dispatch({ selection: { anchor: 13 } });
  CodeMirrorAdapter.Vim.handleKey(v.cm, '<Esc>');
})()`);
await viewer.send('Page.enable');
await viewer.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
await viewer.send('Page.navigate', { url: `${RELAY}/?token=${process.env.MIRROR_TOKEN}#predict` });
await sleep(5000);

const F = `document.getElementById('view').contentDocument`;
const ED = `.workspace-leaf.mod-active .cm-content`;
const TEXT = `(${F}.querySelector('${ED}')?.innerText ?? '')`, LEFT = `(${F}.querySelector('.workspace-leaf.mod-active .cm-fat-cursor')?.style.left ?? '')`;
const mirrorText = () => viewer.ev(TEXT);
const realText = () => real.ev(`document.querySelector('${ED}')?.innerText ?? ''`);
// Key codes for letters, space and the named keys only: a punctuation mark's character code is
// some other key's (`(` is 40, the Down arrow).
const vk = k => ({ Escape: 27, Backspace: 8, Enter: 13, ' ': 32 })[k] ?? (/^[a-z]$/i.test(k) ? k.toUpperCase().charCodeAt(0) : 0);
const key = async k => {
  const text = k.length === 1 ? k : '';
  await viewer.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: k, text, windowsVirtualKeyCode: vk(k) });
  await viewer.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, windowsVirtualKeyCode: vk(k) });
};
// Milliseconds from the key's event until `seen` holds in the viewer, by the page's own clock: a round trip to
// the browser for each look costs more than what is measured (some 20 ms with Firefox).
const timed = async (k, seen) => {
  await viewer.ev(`void (() => {
    window.took = null;
    const on = e => {
      const look = () => { const ms = performance.now() - e.timeStamp; if (${seen}) window.took ??= ms; else if (ms < 2000) setTimeout(look, 0); else window.took ??= 1e9; };
      look();
    };
    for (const w of [window, document.getElementById('view').contentWindow]) w.addEventListener('keydown', on, { capture: true, once: true });
  })()`);
  await key(k);
  for (;;) { const ms = await viewer.ev('window.took'); if (ms !== null) return ms; await sleep(5); }
};
const median = xs => [...xs].sort((a, b) => a - b)[xs.length >> 1];
const settled = async what => { await sleep(600); const [m, r] = [await mirrorText(), await realText()]; check(m === r, `${what}: mirror matches the real app (${JSON.stringify(r.slice(0, 60))})`); };

// The first key of a burst is held until a state with Obsidian's word arrives; let that land.
await key('Escape'); await sleep(300);
await key('A'); await sleep(400);

// 1. Insert mode: each letter visible in the copy before Obsidian could have answered.
let typed = 'one two three';
const lat = [];
for (const ch of ' four') {
  typed += ch;
  lat.push(await timed(ch, `${TEXT}.startsWith(${JSON.stringify(typed)})`));
}
check(median(lat) < 15, `insert: key -> visible median ${median(lat).toFixed(1)} ms (round trip ~40 ms)`);
await settled('insert');

// 2. A burst 5 ms apart ends right; at an ordinary speed no frame shows text that was never typed (a letter twice).
for (const ch of ' five six') { key(ch); await sleep(5); }
await settled('burst');
await viewer.ev(`void (() => { window.drawn = new Set(); const look = () => { drawn.add(${F}.querySelector('${ED} .cm-line').textContent); requestAnimationFrame(() => setTimeout(look, 0)); }; look(); })()`);
const full = await viewer.ev('[...drawn][0]'), more = ' and some more words at the speed people type them at';
for (const ch of more) { await key(ch); await sleep(30); }
await settled('ordinary speed');
const never = (await viewer.ev('[...drawn]')).filter(t => !(full + more).startsWith(t));
check(!never.length, `ordinary speed: no frame shows text never typed${never.length ? ` (${never.length} do, one ends ${JSON.stringify(never[0].slice(-12))})` : ''}`);
for (const _ of more) await key('Backspace');
await settled('taking it back');

// 3. A wrong guess put right: `(` is auto-paired by Obsidian, and backspace through it.
await key('('); await key('x');
await settled('auto-pair');
for (let i = 0; i < 2; i++) await key('Backspace');
await settled('backspace');

// 4. Normal mode: h and l move vim's block cursor at once; x, j and dd never show as typed text.
await key('Escape'); await sleep(600);
for (const k of ['h', 'h', 'l']) {
  const before = await viewer.ev(LEFT);
  const ms = await timed(k, `${LEFT} !== ${JSON.stringify(before)}`);
  check(ms < 15, `normal: ${k} moves the block cursor in ${ms.toFixed(1)} ms`);
}
await settled('h and l');
for (const keys of ['x', 'j', 'dd']) {
  const before = await mirrorText();
  for (const k of keys) key(k);
  const seen = new Set();
  for (const t0 = performance.now(); performance.now() - t0 < 300;) seen.add(await mirrorText());
  const after = await realText();
  seen.delete(before); seen.delete(after);
  check(seen.size === 0, `normal: ${keys} shows nothing but the before and after text${seen.size ? ` (also ${JSON.stringify([...seen])})` : ''}`);
}
await settled('normal-mode edits');

// 5. An empty line, opened with `o`: the letters after it are guessed into it.
await key('o'); await sleep(400);
const empty = [];
let line = '';
for (const ch of 'new') {
  line += ch;
  empty.push(await timed(ch, `${TEXT}.includes(${JSON.stringify(line)})`));
}
check(median(empty) < 15, `empty line: key -> visible median ${median(empty).toFixed(1)} ms`);
await settled('empty line');

// 6. Enter splits a plain line at once (Obsidian drops the blank after the cursor), and typing
// goes on on the new line.
await key('Escape'); await sleep(300);
await key('b'); await sleep(300);
await key('i'); await sleep(400);
const split = await mirrorText();
const enter = await timed('Enter', `${TEXT} !== ${JSON.stringify(split)}`);
check(enter < 15, `Enter: the split visible in ${enter.toFixed(1)} ms`);
await key('x');
await settled('Enter');
await key('Escape'); await sleep(300);

// 7. A text box (the quick switcher's): letters and backspace at once, with a caret after them.
const BOX = `querySelector('.prompt-input')`;
await real.ev(`void app.commands.executeCommandById('switcher:open')`); await sleep(600);
const inBox = () => viewer.ev(`${F}.${BOX}?.value`);
const boxed = [];
for (const [k, want] of [['p', 'p'], ['l', 'pl'], ['q', 'plq'], ['Backspace', 'pl'], ['a', 'pla']]) boxed.push(await timed(k, `${F}.${BOX}?.value === ${JSON.stringify(want)}`));
check(median(boxed) < 15, `text box: key -> visible median ${median(boxed).toFixed(1)} ms`);
await sleep(600);
const [here, there] = [await inBox(), await real.ev(`document.${BOX}?.value`)];
check(here === 'pla' && there === here, `text box: mirror matches the real app (${JSON.stringify(there)})`);
check(await viewer.ev(`((c, b) => !!c && c.left > b.left && c.right < b.right && c.top >= b.top && c.bottom <= b.bottom)(${F}.querySelector('.mirror-caret')?.getBoundingClientRect(), ${F}.${BOX}.getBoundingClientRect())`), 'text box: the caret is drawn in it');
await key('Escape'); await sleep(300);

// 8. j and k in normal mode, onto lines with a link, bold or code too: at once where no Markdown shows or hides
// for the cursor, and no frame has the block anywhere but where it was or where Obsidian then puts it.
const LINES = ['# Heading', 'plain text after a heading', '- an item with **bold** words and a [[link]] in it', 'far from `code` and **bold** text, a paragraph', '', '1. **bold** opens this item, then plain words', '- [ ] a task to do some day', 'an escaped\\_letter on a line', '```js', 'const a = 1, b = 2, c = 3;', '```',
  '> [!note] A callout', '> its body', '---', 'plain, below a callout', 'plain again', 'and [text](https://example.com/) at the end', 'the end of the callout', '', 'after it', 'last line'];
await real.ev(`(async () => {
  await app.vault.modify(app.vault.getAbstractFileByPath(${JSON.stringify(PATH)}), ${JSON.stringify(LINES.join('\n') + '\n')});
  app.workspace.activeEditor.editor.cm.focus();
})()`);
await sleep(600);
await viewer.ev(`void (window.places = [], (function look() {
  const c = ${F}.querySelector('.workspace-leaf.mod-active .cm-fat-cursor.cm-cursor-primary'), b = c?.getBoundingClientRect();
  const at = b && [b.left, b.top, b.height].map(Math.round).join() + ' ' + c.textContent.trim();
  if (at && at !== places.at(-1)) places.push(at);
  requestAnimationFrame(() => setTimeout(look, 0));
})())`);
const onLine = `(v => v.state.doc.lineAt(v.state.selection.main.head).number)(app.workspace.activeEditor.editor.cm)`;
// The same place to a pixel or two, and the same letter.
const same = (p, q) => p.split(' ')[1] === q.split(' ')[1] && p.split(' ')[0].split(',').every((n, i) => Math.abs(n - q.split(' ')[0].split(',')[i]) <= 2);
const quick = new Set(), astray = [];
let moves = 0;
for (const col of [0, 6, 16]) {
  await real.ev(`(v => v.dispatch({ selection: { anchor: v.state.doc.line(2).from + ${col} } }))(app.workspace.activeEditor.editor.cm)`);
  await key('l'); await key('h'); await sleep(400);
  for (const k of [...'j'.repeat(LINES.length - 2), ...'k'.repeat(LINES.length - 2)]) {
    const from = await real.ev(onLine), before = await viewer.ev(`(window.places = places.slice(-1))[0]`);
    const ms = await timed(k, 'places.length > 1');
    await sleep(150);
    const drawn = await viewer.ev('places'), to = await real.ev(onLine);
    moves++;
    if (ms < 30) quick.add(`${from}${k}${col}`);
    if (drawn.some(p => !same(p, before) && !same(p, drawn.at(-1)))) astray.push(`${k} at ${col} from ${JSON.stringify(LINES[from - 1])} to ${JSON.stringify(LINES[to - 1])}: ${drawn.join(' | ')}`);
  }
}
check(!astray.length, `j and k: ${moves} moves, the block never drawn astray${astray.map(a => `\n       ${a}`).join('')}`);
const slow = ['2j0', '3j0', '4j0', '5j0', '2j6', '3j16', '6j16', '15j6', '6k0', '3k0'].filter(m => !quick.has(m));
check(!slow.length, `j and k: drawn at once ${quick.size} of ${moves}${slow.length ? `, not ${slow.join(' ')}` : ''}`);

// 9. A table's cells are editors of their own, in the note's vim mode: its keys are not typed text there.
await real.ev(`(async () => {
  await app.vault.modify(app.vault.getAbstractFileByPath(${JSON.stringify(PATH)}), '\\n| ab | cd |\\n| --- | --- |\\n| ef | gh |\\n');
  (v => { v.focus(); v.dispatch({ selection: { anchor: 0 } }); })(app.workspace.activeEditor.editor.cm);
})()`);
await sleep(500);
await key('j'); await sleep(400);
check(await real.ev(`!!document.activeElement.closest('.cm-table-widget, .table-cell-wrapper')`), 'table: j goes into it');
const flashed = new Set();
for (const k of 'jkl') {
  key(k);
  for (const t0 = performance.now(); performance.now() - t0 < 300;) if (/[jkl]/.test(await mirrorText())) flashed.add(k);
}
check(!flashed.size, `table: j, k and l are never drawn as text${flashed.size ? ` (${[...flashed]} was)` : ''}`);

await real.ev(`void (f => f && app.vault.delete(f))(app.vault.getAbstractFileByPath(${JSON.stringify(PATH)}))`);
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
