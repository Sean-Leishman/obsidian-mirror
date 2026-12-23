// When a key typed into a vim may be drawn before Obsidian answers. The rules are tether's
// (`vim-gate-cases.tsv` in that repo), and test/gate.mjs checks them against a copy of its cases.

// What the editor's state, as the agent reports it, says about the keys not yet answered.
export function gateOf({ mode, pending, popup, reach, lines }) {
  if (mode === 'insert') return popup ? 'cautious' : 'insert';
  if (mode === 'normal' && !pending && (reach || lines)) return 'motion';
  if (mode === 'unknown') return 'block';
  return 'cautious';
}

// What to do with `key` (a character, or 'BS') typed under `gate`: 'show' it at once, move the
// cursor 'left' or 'right' at once, or 'hold' it until Obsidian answers.
export function verdict(gate, key, { mapped = '', reach } = {}) {
  if (gate === 'insert') return mapped.includes(key) ? 'hold' : 'show';
  if (gate === 'motion') {
    const { lo, at, hi } = reach;
    if (key === 'h' && lo < at) return 'left';
    if (key === 'l' && at < hi) return 'right';
  }
  return 'hold';
}

// Where a vim motion in normal mode takes the cursor, among the lines the agent measured around it
// (`lines` in vimGate there): `rows` of plain text, the cursor at `row`, `col`, aiming for column
// `want` on its way up or down (Infinity after `$`). `lands`: by the same row numbers, where `j` and `k`
// go on lines that are not plain. Returns the new { row, col, want }, or null when the motion leaves
// those lines or is not one of these.
export function motion(key, { row, col, want }, rows, lands = {}) {
  const last = r => Math.max(rows[r].text.length - 1, 0);
  // On a line of blanks only, vim stops on the last of them.
  const firstNonBlank = r => { const i = rows[r].text.search(/\S/); return i < 0 ? last(r) : i; };
  const to = (r, c, w = c) => ({ row: r, col: c, want: w });
  if (key === 'j' || key === 'k') {
    const r = row + (key === 'j' ? 1 : -1);
    return rows[r] ? to(r, Math.min(want, last(r)), want) : lands[r] ? to(r, lands[r].col, want) : null;
  }
  if (!rows[row]) return null;
  switch (key) {
    case 'h': return to(row, Math.max(col - 1, 0));
    case 'l': return to(row, Math.min(col + 1, last(row)));
    case '0': return to(row, 0);
    case '^': return to(row, firstNonBlank(row));
    case '$': return to(row, last(row), Infinity);
    case 'Enter': case '+': case '-': {
      const r = row + (key === '-' ? -1 : 1);
      return rows[r] ? to(r, firstNonBlank(r)) : null;
    }
    case 'w': case 'W': case 'e': case 'E': case 'b': case 'B': return word(key, row, col, rows);
  }
  return null;
}

// Where a word motion from `at` lands in the measured stretch of a line (`reach`), or null if it gets
// to either end, past which the word may go on.
export function within(reach, at, key) {
  const p = reach && /^[wbe]$/i.test(key) ? word(key, 0, at, [{ text: reach.chars }]) : null;
  return p && p.col > reach.lo && p.col < reach.hi ? p.col : null;
}

// Vim's word motions, over the measured lines joined by newlines; null where they would go past them.
function word(key, row, col, rows) {
  const starts = [];
  let text = '';
  for (const r of rows) { starts.push(text.length); text += r.text + '\n'; }
  const n = text.length - 1, big = key === key.toUpperCase();
  // 0 blank (newlines too), 1 punctuation, 2 a word character; for W, E and B all non-blank is one.
  const kind = i => /\s/.test(text[i]) ? 0 : big || /\w/.test(text[i]) ? 2 : 1;
  // An empty line is a word of its own to w and b.
  const empty = i => text[i] === '\n' && (i === 0 || text[i - 1] === '\n');
  let i = starts[row] + col;
  if (key === 'w' || key === 'W') {
    const k = kind(i);
    if (k) while (i < n && kind(i) === k) i++;
    else i++;
    while (i < n && !kind(i) && !empty(i)) i++;
  } else if (key === 'e' || key === 'E') {
    i++;
    while (i < n && !kind(i)) i++;
    const k = kind(i);
    while (i + 1 < n && kind(i + 1) === k) i++;
  } else {
    i--;
    while (i >= 0 && !kind(i) && !empty(i)) i--;
    if (i >= 0 && !empty(i)) {
      const k = kind(i);
      while (i > 0 && kind(i - 1) === k) i--;
    }
  }
  if (i < 0 || i >= n) return null;
  const r = starts.findLastIndex(s => s <= i);
  return { row: r, col: i - starts[r], want: i - starts[r] };
}
