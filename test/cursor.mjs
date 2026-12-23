// The cursor in the copy must be where Obsidian's is, on the same text, on every kind of line, and
// the copy must follow Obsidian's own scrolling. Run against a scratch copy of a vault (it writes a
// note), with a VIEWER browser (headless Chromium, debugging port 9444) as in predict.mjs.
// Usage: MIRROR_TOKEN=<relay token> REAL_PORT=9335 RELAY=http://127.0.0.1:8485 node test/cursor.mjs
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
const fail = what => { console.log(`FAIL ${what}`); failed++; };

const PATH = '01 Fleeting Notes/cursor-test.md';
const LINES = ['# Heading', '', 'plain', 'long '.repeat(60).trim(), '## A **bold** heading', '**bold**, *italic*, `code` and ==mark==', 'a [[link]] and [text](https://example.com/)',
  '- item', '\t- nested', '1. first', '- [ ] task', '> quote', '```js', 'const a = 1;', '```', '> [!note] Callout', '> body', '', '| a | b |', '| --- | --- |', '| c | d |', '',
  '$x^2 + y^2$ maths', '    indented', 'a #tag here', '---', 'after a rule', 'last'];
await real.ev(`(async () => {
  const old = app.vault.getAbstractFileByPath(${JSON.stringify(PATH)});
  if (old) await app.vault.delete(old);
  await app.workspace.getLeaf().openFile(await app.vault.create(${JSON.stringify(PATH)}, ${JSON.stringify(LINES.join('\n') + '\n')}));
  const v = app.workspace.activeEditor.editor.cm;
  v.focus();
  v.dispatch({ selection: { anchor: 0 } });
  CodeMirrorAdapter.Vim.handleKey(v.cm, '<Esc>');
})()`);
await viewer.send('Page.enable');
await viewer.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
await viewer.send('Page.navigate', { url: `${RELAY}/?token=${process.env.MIRROR_TOKEN}#predict` });
await sleep(4000);

const vk = k => ({ Escape: 27 })[k] ?? (/^[a-z]$/i.test(k) ? k.toUpperCase().charCodeAt(0) : 0);
const key = async k => {
  const text = k.length === 1 ? k : '';
  await viewer.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: k, text, windowsVirtualKeyCode: vk(k) });
  await viewer.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, windowsVirtualKeyCode: vk(k) });
};
// The same look at either page: the cursor (vim's block, or `caret`), its letter, and the active line.
const look = (d, caret) => `((d, caret) => {
  const ed = d.querySelector('.workspace-leaf.mod-active .cm-editor'), block = ed.querySelector('.cm-fat-cursor.cm-cursor-primary');
  const at = block ? block.getBoundingClientRect() : caret(), line = ed.querySelector('.cm-line.cm-active')?.getBoundingClientRect();
  return { x: at?.left, y: at?.top, letter: block?.textContent, line: line?.top, scroll: ed.querySelector('.cm-scroller').scrollTop };
})(${d}, ${caret})`;
const DOC = `document.getElementById('view').contentDocument`;
// The browser's own caret; between a line's children it has no box, and CodeMirror says where it is.
const inReal = look('document', `() => getSelection().getRangeAt(0).getClientRects()[0] ?? (v => v.coordsAtPos(v.state.selection.main.head))(app.workspace.activeEditor.editor.cm)`);
const inCopy = look(DOC, `() => ${DOC}.querySelector('.mirror-caret')?.getBoundingClientRect()`);
let places = 0;
async function check(what) {
  places++;
  let wrong;
  for (const t0 = performance.now(); performance.now() - t0 < 500;) {
    await sleep(40);
    const [r, c] = [await real.ev(inReal), await viewer.ev(inCopy)];
    wrong = Object.keys(r).filter(k => typeof r[k] === 'number' ? !(Math.abs(r[k] - c[k]) <= 2) : r[k] !== c[k]).map(k => `${k} ${c[k]}, Obsidian has ${r[k]}`);
    if (!wrong.length) return;
  }
  fail(`${what}: ${wrong.join('; ')}`);
}

// 1. On every line: the block cursor, also with a word selected, the text caret at its end, and the caret after a
// typed letter.
await key('Escape');
const onLine = () => real.ev(`(v => v.state.doc.lineAt(v.state.selection.main.head).number)(app.workspace.activeEditor.editor.cm)`);
for (let n = 1; n < LINES.length; n = await onLine()) {
  const name = JSON.stringify(LINES[n - 1].slice(0, 24));
  await check(`normal mode on ${name}`);
  for (const k of 'viw') await key(k);
  await check(`a word selected on ${name}`);
  await key('Escape');
  await key('A'); await check(`insert mode at the end of ${name}`);
  await key('z'); await check(`after a letter typed at the end of ${name}`);
  for (const k of ['Escape', 'u', '0', 'j']) await key(k);
  await sleep(120);
}

// 2. Obsidian scrolling back to where the viewer has been with the wheel.
const SC = `.workspace-leaf.mod-active .cm-scroller`;
const wheel = async d => { await viewer.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 700, y: 400, deltaX: 0, deltaY: d }); await sleep(120); };
await real.ev(`void (document.querySelector('${SC}').scrollTop = 0)`); await sleep(300);
for (const d of [100, 100, 100]) await wheel(d);
for (const top of [250, 100]) { await real.ev(`void (document.querySelector('${SC}').scrollTop = ${top})`); await sleep(300); }
const at100 = async what => {
  const [r, c] = [await real.ev(`document.querySelector('${SC}').scrollTop`), await viewer.ev(`${DOC}.querySelector('${SC}').scrollTop`)];
  places++;
  if (r !== 100 || c !== r) fail(`${what} scrolled back to 100: Obsidian is at ${r}, the copy at ${c}`);
};
await at100('Obsidian');

// 3. And the viewer, with the wheel, to where Obsidian last scrolled.
for (const d of [100, -100]) await wheel(d);
await sleep(300);
await at100('the viewer');

// 4. Both stay there when a tooltip comes and goes, and in a viewer that opens the page only now.
await real.ev(`void (window.tip = document.body.appendChild(document.createElement('div')))`); await sleep(300);
await at100('before a tooltip, the viewer');
await real.ev(`window.tip.remove()`); await sleep(300);
for (const url of ['about:blank', `${RELAY}/?token=${process.env.MIRROR_TOKEN}`]) await viewer.send('Page.navigate', { url });
await sleep(5000);
await at100('before the page was opened, Obsidian');

// 5. In a browser that lays text out otherwise (Firefox: a divider 2 px tall, not 24; other widths), the block
// stays on its letter, here the last of each line, and Obsidian's coordinates on the right lines.
await viewer.ev(`void (${DOC}.head.appendChild(Object.assign(${DOC}.createElement('style'), { textContent: '.cm-line { word-spacing: 2px } .cm-content > .hr { height: 2px }' })))`);
await key('Escape'); for (const k of 'gg') await key(k);
const onLetter = `(d => {
  const ed = d.querySelector('.workspace-leaf.mod-active .cm-editor'), line = ed.querySelector('.cm-line.cm-active'), texts = line && d.createTreeWalker(line, 4);
  let t, r = d.createRange(); while (texts?.nextNode()) t = texts.currentNode;
  if (!t?.length) return null;
  r.setStart(t, t.length - 1); r.setEnd(t, t.length);
  const a = ed.querySelector('.cm-fat-cursor.cm-cursor-primary').getBoundingClientRect(), b = r.getBoundingClientRect();
  return { x: a.left - b.left, y: a.top - b.top, line: line.getBoundingClientRect().top - ed.querySelector('.cm-content').getBoundingClientRect().top };
})`;
for (let n = 1; n < LINES.length; n++) {
  await key('$'); await sleep(200);
  const [r, c] = [await real.ev(`${onLetter}(document)`), await viewer.ev(`${onLetter}(${DOC})`)];
  if (r) { places++; if (!c || Object.keys(r).some(k => Math.abs(r[k] - c[k]) > 2)) fail(`other layout, line ${JSON.stringify(LINES[(await onLine()) - 1]?.slice(0, 24))}: ${JSON.stringify(c)}, Obsidian has ${JSON.stringify(r)}`); }
  await key('j');
}

await real.ev(`(f => f && app.vault.delete(f))(app.vault.getAbstractFileByPath(${JSON.stringify(PATH)}))`);
console.log(failed ? `${failed} of ${places} places wrong` : `all ${places} places right`);
process.exit(failed ? 1 : 0);
