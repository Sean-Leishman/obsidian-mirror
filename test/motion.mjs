// The vim motions the viewer guesses (`motion` in public/gate.js) against Obsidian's own vim, on a
// scratch copy of the vault (it writes a note): every motion from every column of some plain lines,
// with and without vim's remembered column, and each guess must land where vim does. So must a word
// motion guessed from only part of the line (`within`), here all but its ends. A motion the rules do
// not guess is fine; a guess that lands elsewhere is a failure.
// Usage: REAL_PORT=9335 node test/motion.mjs
import fs from 'node:fs';
import path from 'node:path';

const REAL = Number(process.env.REAL_PORT || 9333);
const here = path.dirname(new URL(import.meta.url).pathname);
const rules = fs.readFileSync(path.join(here, '../public/gate.js'), 'utf8').replace(/^export /gm, '');
const list = await (await fetch(`http://127.0.0.1:${REAL}/json`)).json();
const ws = new WebSocket(list.find(t => t.type === 'page' && t.url.includes('index.html')).webSocketDebuggerUrl);
await new Promise(r => ws.onopen = r);
const run = expression => new Promise(resolve => {
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id === 1) resolve(m.result.result?.value ?? m.result); };
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
});

const result = await run(`(async () => {
  ${rules}
  const lines = ['foo bar.baz  qux', 'short', '', '  indented line here', '   ', 'x', '', '', 'a_b-c d  (e)f', '- item – “two” → b', '\\tcode(x)', 'end of it all'];
  const file = '01 Fleeting Notes/motion-test.md';
  const old = app.vault.getAbstractFileByPath(file);
  if (old) await app.vault.delete(old);
  await app.workspace.getLeaf().openFile(await app.vault.create(file, lines.join('\\n') + '\\n'));
  const v = app.workspace.activeEditor.editor.cm, Vim = CodeMirrorAdapter.Vim, cm = v.cm;
  v.focus();
  const rows = lines.map(text => ({ text }));
  const start = r => lines.slice(0, r).reduce((n, l) => n + l.length + 1, 0);
  const at = () => { const h = v.state.selection.main.head, l = v.state.doc.lineAt(h); return { row: l.number - 1, col: h - l.from }; };
  let cases = 0, guessed = 0;
  const wrong = [];
  // '' starts fresh; j and $ first leave vim remembering a column, as the agent reports it.
  for (const first of ['', 'j', '$']) for (let row = 0; row < lines.length; row++) for (let col = 0; col < Math.max(lines[row].length, 1); col++) {
    for (const key of ['h', 'l', '0', '^', '$', 'j', 'k', 'Enter', '+', '-', 'w', 'W', 'e', 'E', 'b', 'B']) {
      v.dispatch({ selection: { anchor: start(row) + col } });
      Vim.handleKey(cm, '<Esc>');
      if (first) Vim.handleKey(cm, first);
      const vim = cm.state.vim, last = vim.lastMotion?.name;
      const from = at();
      if (from.row >= rows.length) continue;  // past the last line, onto the note's closing newline
      from.want = last === 'moveByLines' || last === 'moveToEol' ? vim.lastHPos ?? Infinity : from.col;
      const guess = motion(key, from, rows);
      Vim.handleKey(cm, key === 'Enter' ? '<CR>' : key);
      const to = at();
      cases++;
      const part = lines[from.row].slice(1, -1), c = from.col - 1;
      const inPart = c >= 0 && c < part.length ? within({ lo: 0, hi: part.length - 1, chars: part }, c, key) : null;
      if (inPart !== null && (to.row !== from.row || to.col !== inPart + 1)) wrong.push(\`\${first}\${key} from \${from.row}:\${from.col} in part of the line: guessed \${inPart + 1}, vim went to \${to.row}:\${to.col}\`);
      if (!guess) continue;
      guessed++;
      if (guess.row !== to.row || guess.col !== to.col) wrong.push(\`\${first}\${key} from \${from.row}:\${from.col}: guessed \${guess.row}:\${guess.col}, vim went to \${to.row}:\${to.col}\`);
    }
  }
  await app.vault.delete(app.vault.getAbstractFileByPath(file));
  return { cases, guessed, wrong };
})()`);
if (!result.wrong) { console.log("FAIL the page threw:", JSON.stringify(result).slice(0, 600)); process.exit(1); }
console.log(`${result.cases} motions, ${result.guessed} guessed, ${result.wrong.length} guessed wrong`);
for (const w of result.wrong.slice(0, 20)) console.log('FAIL', w);
process.exit(result.wrong.length ? 1 : 0);
