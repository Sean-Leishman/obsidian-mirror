// Injected into Obsidian's page by the relay. Sends one snapshot of the page, then a
// stream of changes, through the `__mirrorEmit` binding. It changes nothing in the page except
// scroll positions, which the viewer scrolls locally and sends back (see scrollTo), and scrollbars.
(() => {
  if (window.__mirror) { window.__mirror.snapshot(); return; }

  const emit = msg => window.__mirrorEmit(JSON.stringify(msg));
  const HTML_NS = 'http://www.w3.org/1999/xhtml';
  // A pop-out window's <base> (app://) would leave every relative address in the copy unresolvable;
  // addresses are made whole here instead (see attrValue).
  const SKIP = new Set(['SCRIPT', 'NOSCRIPT', 'BASE']);
  // Obsidian's CSP <meta> would block the /res/ stylesheets (Firefox applies it even when inserted
  // late), and script preload links would only fetch Obsidian's code for nothing.
  const skip = n => SKIP.has(n.tagName) || (n.tagName === 'META' && n.httpEquiv)
    || (n.tagName === 'LINK' && !/\b(stylesheet|icon)\b/i.test(n.rel));
  const FORM = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

  // An id is valid only while its node is in the page; a node that leaves is forgotten,
  // so if it comes back it is sent again in full instead of as a possibly stale reference.
  let ids = new WeakMap();
  let byId = new Map();
  let next = 1;

  // The browser can't load app:// URLs, so route them through the relay's /res/ proxy.
  // The relay puts its start id into RES when it injects this, so browsers may cache app files for good.
  const RES = '/res/';
  const rw = s => s.replace(/\b(app|file):\/\//g, (_, scheme) => `${RES}${scheme}/`);
  const attrValue = (el, name, value) => {
    if ((name === 'href' || name === 'src') && value) {
      try { value = new URL(value, document.baseURI).href; } catch {}
    }
    return rw(value);
  };
  const cssOf = sheet => {
    // MathJax names its fonts by a path from Obsidian's root, which here would be the relay's.
    try { return rw([...sheet.cssRules].map(r => r.cssText).join('\n').replace(/\burl\((["']?)\/(?!\/)/g, 'url($1app://obsidian.md/')); } catch { return ''; }
  };
  // Rule counts, to notice CSS inserted with insertRule (CodeMirror does this), which fires no mutation.
  const ruleCount = sheet => { try { return sheet.cssRules.length; } catch { return 0; } };
  const styleCounts = new WeakMap();
  const vals = new WeakMap(); // last value sent per form field

  function ser(n) {
    const known = ids.get(n);
    if (known) return { ref: known };
    if (n.nodeType === 3) {
      const id = next++; ids.set(n, id); byId.set(id, n);
      return { id, t: n.data };
    }
    if (n.nodeType !== 1 || skip(n)) return null;
    const id = next++; ids.set(n, id); byId.set(id, n);
    const o = { id, tag: n.localName, a: {} };
    if (n.namespaceURI !== HTML_NS) o.ns = n.namespaceURI;
    for (const at of n.attributes) {
      if (!at.name.startsWith('on')) o.a[at.name] = attrValue(n, at.name, at.value);
    }
    if (FORM.has(n.tagName)) vals.set(n, o.v = n.value);
    if (n.tagName === 'STYLE') {
      o.css = cssOf(n.sheet);
      styleCounts.set(n, ruleCount(n.sheet));
    } else {
      o.c = [...n.childNodes].map(ser).filter(Boolean);
    }
    if (n.scrollTop || n.scrollLeft) o.s = [n.scrollTop, n.scrollLeft];
    return o;
  }

  function forget(n, dropped) {
    const id = ids.get(n);
    if (!id) return;
    ids.delete(n);
    byId.delete(id);
    dropped.push(id);
    for (const c of n.childNodes) forget(c, dropped);
  }

  const adoptedCss = () => [...document.adoptedStyleSheets].map(cssOf);
  let adoptedSig = '';
  const adoptedSignature = () => document.adoptedStyleSheets.map(ruleCount).join(',');

  function snapshot() {
    ids = new WeakMap();
    byId = new Map();
    adoptedSig = adoptedSignature();
    emit({ type: 'snapshot', root: ser(document.documentElement), sheets: adoptedCss() });
    rowSent = new WeakMap();
    blockSent = '';
    emit({ type: 'ops', ops: [...rowOps(), ...blockOps()] });
    caretSent = gateSent = '';
    held = [];
    caretSoon();
  }

  // The browser's own text caret (CodeMirror in vim insert mode, the note title) is not part of the
  // page, so the copy can't show it: send where it is, for the copy to draw.
  let caretSent = '', caretTimer = null;
  //
  // Sent as a place in the text, which the viewer measures in its own copy: coordinates from this
  // page can be off there by a scroll or a line wrap. x, y and h are for when it cannot.
  // A selection is sent the same way: Obsidian has the browser highlight it (visual mode too),
  // which is no more part of the page than the caret is.
  const point = (...at) => { const [n, off] = inText(...at), id = ids.get(n); return id && (n.nodeType === 3 ? { id, off } : { id, i: off }); };
  // CodeMirror often leaves the caret between a line's children, where it has no box and no text to
  // type into: the same place as the end of the text before it, unless a widget ends there.
  function inText(n, off) {
    if (n.nodeType === 3) return [n, off];
    let c = n.childNodes[off - 1];
    while (c?.nodeType === 1 && c.isContentEditable) c = c.lastChild;
    return c?.nodeType === 3 ? [c, c.length] : [n, off];
  }
  // The text box being typed in, if any, and its caret (null while text in it is selected).
  function box() {
    const el = document.activeElement, id = ids.get(el);
    if (!id || el.tagName !== 'INPUT' || !/^(text|search|url|tel)$/.test(el.type)) return null;
    return { el, at: el.selectionStart === el.selectionEnd ? { id, v: el.selectionStart } : null };
  }
  function caret() {
    const text = box();
    if (text) return text.at && { at: text.at, color: getComputedStyle(text.el).caretColor };
    const sel = document.getSelection(), el = document.activeElement;
    if (!sel.rangeCount || !el?.isContentEditable) return null;
    const range = sel.getRangeAt(0);
    if (!sel.isCollapsed) {
      const ends = [point(range.startContainer, range.startOffset), point(range.endContainer, range.endOffset)];
      return ends.every(Boolean) ? { sel: ends, color: getComputedStyle(el).getPropertyValue('--text-selection') } : null;
    }
    // CodeMirror draws its own cursor (vim's block) in its cursor layer; that one is mirrored.
    if (el.closest('.cm-editor')?.querySelector('.cm-cursorLayer > *')) return null;
    const color = getComputedStyle(el).caretColor;
    if (color === 'transparent' || color === 'rgba(0, 0, 0, 0)') return null;
    let b = range.getClientRects()[0];
    if (!b) {  // a collapsed range on an empty line has no box; use its line's
      const n = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
      const r = n.getBoundingClientRect();
      b = { left: r.left + parseFloat(getComputedStyle(n).paddingLeft), top: r.top, height: r.height };
    }
    return { at: point(range.startContainer, range.startOffset), x: b.left, y: b.top, h: b.height, color };
  }
  function caretSoon() {
    caretTimer ??= setTimeout(() => {
      caretTimer = null;
      // While input is in flight its ack carries both.
      if (busy()) return;
      if (held.length) release();  // the caret may be in text not sent yet
      const c = caret(), sig = JSON.stringify(c), gate = vimGate(), gsig = JSON.stringify(gate);
      if (sig === caretSent && gsig === gateSent) return;
      caretSent = sig;
      gateSent = gsig;
      emit({ type: 'ops', ops: [{ op: 'caret', c }], gate });
    }, 0);
  }

  // ---- What a key typed now will do, for the viewer to draw it before Obsidian answers. ----
  // The rules that turn this into a verdict are shared with tether: see public/gate.js.
  let gateSent = '';
  // Keys Obsidian turns into more than themselves: auto-paired brackets and Markdown, and the
  // closers it may type over instead of inserting.
  const PAIRED = { autoPairBrackets: '()[]{}\'"', autoPairMarkdown: '*_`' };
  const PRINTABLE = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join('');
  // Suggestion popups that were up when insert mode began; null outside insert mode.
  let insertPopups = null;

  function vimGate() {
    const text = box();
    if (text) return { mode: text.at ? 'insert' : 'other', at: text.at };
    const el = document.activeElement, sel = document.getSelection();
    if (!el?.isContentEditable || !sel.rangeCount) return { mode: 'unknown' };
    const at = sel.isCollapsed ? where(sel.focusNode, sel.focusOffset) : null;
    const view = window.app?.workspace.activeEditor?.editor?.cm;
    const vim = view?.cm?.state.vim, is = vim?.inputState;
    // The note title, or an editor without vim: typed text goes in where the caret is. A table cell has an
    // editor of its own, in the note's vim mode.
    if (view?.contentDOM !== el || !vim) return { mode: sel.isCollapsed && (!vim || vim.insertMode || !view.dom.contains(el)) ? 'insert' : 'other', at };
    const mode = vim.insertMode ? (view.cm.state.overwrite || !sel.isCollapsed ? 'other' : 'insert')
      : vim.visualMode ? 'other' : 'normal';
    const pending = !!(is.keyBuffer.length || is.operator || is.motion || is.prefixRepeat.length
      || is.motionRepeat.length || is.registerName || vim.expectLiteralNext);
    const popups = [...document.querySelectorAll('.suggestion-container')];
    insertPopups = mode === 'insert' ? insertPopups ?? new Set(popups) : null;
    const popup = mode === 'insert' && popups.some(p => !insertPopups.has(p));
    // The Vimrc Support plugin can map any key in insert mode; its mappings are not read here.
    const mapped = app.plugins.enabledPlugins.has('obsidian-vimrc-support') ? PRINTABLE
      : Object.keys(PAIRED).filter(k => app.vault.getConfig(k)).map(k => PAIRED[k]).join('');
    const reach = mode === 'normal' && !pending ? reachOf(view) : null;
    const lines = mode === 'normal' && !pending ? linesOf(view) : null;
    // Enter only splits the line there (minus blanks after the cursor), with no list, quote or
    // indent to carry on.
    const line = view.state.doc.lineAt(view.state.selection.main.head);
    const enter = mode === 'insert' && !/^\s/.test(line.text) && !!plainLine(view, line);
    return { mode, pending, popup, mapped, reach, lines, enter, at };
  }

  // Vim's block cursor, as the letter it is on and how far from that letter's box it is drawn: a line
  // may wrap elsewhere in the copy. Sent along with the changes that move it, which come some milliseconds after
  // the selection's: tied to the letter it was on before, it would show one letter on top of another.
  let blockSent = '';
  function blockOps() {
    const block = blockOf(window.app?.workspace.activeEditor?.editor?.cm), sig = JSON.stringify(block);
    if (sig === blockSent) return [];
    blockSent = sig;
    return [{ op: 'block', block }];
  }
  function blockOf(view) {
    const el = view?.dom.querySelector('.cm-fat-cursor.cm-cursor-primary'), cur = ids.get(el);
    if (!cur) return null;
    // Of a selection that runs forwards vim draws it on the last letter, not after it.
    const { anchor, head } = view.state.selection.main, last = anchor < head && view.state.sliceDoc(head, head + 1) !== '\n';
    const { node, offset } = view.domAtPos(last ? head - 1 : head), at = where(node, offset);
    if (!at) return null;
    const c = el.getBoundingClientRect(), t = letterBox(byId.get(at.id), at.off);
    return { cur, at, dx: c.left - t.left, dy: c.top - t.top };
  }
  // The same in the client: the letter after `off`, else the one before; an empty line's own box.
  function letterBox(n, off) {
    if (n.nodeType !== 3) return n.getBoundingClientRect();
    const r = document.createRange(), from = Math.min(off, n.length - 1);
    r.setStart(n, from);
    r.setEnd(n, from + 1);
    return r.getBoundingClientRect();
  }

  // Where typed text goes: a text node and offset, or an empty line and a child index in it.
  function where(...at) {
    const [n, off] = inText(...at), id = ids.get(n);
    if (!id) return null;
    if (n.nodeType === 3) return { id, off };
    return n.textContent === '' ? { id, i: off } : null;
  }

  // In normal mode, the characters on the cursor's line that `h` and `l` reach one per key, and
  // where vim's block cursor is drawn on each, in its own coordinates. Kept within the text node
  // the cursor is on: moving onto its edge can make Live Preview show the Markdown it hides next
  // to it, which moves the text, so edges that are not the line's own are left out.
  const REACH = 40;
  function reachOf(view) {
    const head = view.state.selection.main.head;
    const cur = view.dom.querySelector('.cm-fat-cursor.cm-cursor-primary');
    const { node, offset } = view.domAtPos(head);
    if (!cur || !ids.get(cur) || node.nodeType !== 3 || !ids.get(node)) return null;
    const line = view.state.doc.lineAt(head), from = head - offset, to = from + node.length;
    if (view.state.doc.sliceString(from, to) !== node.data) return null;
    const first = Math.max(from > line.from ? from + 1 : from, head - REACH);
    const last = Math.min(to < line.to ? to - 2 : to - 1, head + REACH);
    const top = view.coordsAtPos(head, 1)?.top;
    const ok = p => p >= first && p <= last && /[\x20-\x7e]/.test(node.data[p - from])
      && view.coordsAtPos(p, 1)?.top === top;
    if (!ok(head)) return null;
    let lo = head, hi = head;
    while (ok(lo - 1)) lo--;
    while (ok(hi + 1)) hi++;
    const dx = parseFloat(cur.style.left) - view.coordsAtPos(head, 1).left;
    const xs = [];
    for (let p = lo; p <= hi; p++) xs.push(view.coordsAtPos(p, 1).left + dx);
    return { lo: 0, at: head - lo, hi: hi - lo, xs, chars: node.data.slice(lo - from, hi - from + 1), cur: ids.get(cur) };
  }

  // The page's element for `line` if it shows just the line's text: nothing Live Preview hides or draws.
  function shownLine(view, line) {
    const el = lineEl(view, line);
    return el && ids.get(el) && el.textContent === line.text ? el : null;
  }
  function lineEl(view, line) {
    const { node, offset } = view.domAtPos(line.from);
    const at = node.nodeType === 3 ? node.parentElement : node === view.contentDOM ? node.childNodes[offset] : node;
    const el = at?.closest?.('.cm-line');
    return el && view.posAtDOM(el) === line.from ? el : null;  // not the one after a hidden line
  }
  const kindOf = el => [...el.classList].filter(c => c !== 'cm-active').join(' ');
  // One that is not a heading, list, quote or code line either.
  function plainLine(view, line) {
    const el = shownLine(view, line);
    return el && !el.querySelector(':not(br)') && kindOf(el) === 'cm-line' ? el : null;
  }
  // Inline Markdown and HTML, which Live Preview shows only while the cursor is on it: a motion on
  // its line can move the text. The marks that open a line stay as long as the cursor is on the line.
  const INLINE = '[class*="cm-formatting-"]:not(.cm-formatting-list, .cm-formatting-quote, .cm-formatting-header), .cm-tag';

  // In normal mode, the lines around the cursor that vim motions are guessed on (`motion` in
  // public/gate.js); the viewer finds where a character is in its own copy of the line. Only a run of
  // lines of one kind (paragraph, list level, code) that show their text as written: moving onto any
  // other shows its Markdown, which moves the text. ASCII, with the dashes, quotes, arrows and signs
  // vim also counts as punctuation, and all on screen (moving off it would scroll).
  const LINES = 3, WIDE = 1000;
  function linesOf(view) {
    const { doc } = view.state, head = view.state.selection.main.head, here = doc.lineAt(head);
    const cur = view.dom.querySelector('.cm-fat-cursor.cm-cursor-primary');
    if (!cur || !ids.get(cur)) return null;
    const box = view.scrollDOM.getBoundingClientRect();
    let kind = null;
    const plain = n => {
      const line = doc.line(n), el = shownLine(view, line);
      if (!el || line.length > WIDE || !/^[\t\x20-\x7e\u2010-\u2027\u2190-\u22ff]*$/.test(line.text) || el.querySelector(INLINE)) return null;
      if ((kind ??= kindOf(el)) !== kindOf(el)) return null;
      const r = el.getBoundingClientRect();
      if (r.top < box.top || r.bottom > box.bottom) return null;
      return { from: line.from, text: line.text, id: ids.get(el) };
    };
    const mid = plain(here.number), rows = mid ? [mid] : [];
    let at = 0;
    for (let n = here.number - 1; mid && n >= Math.max(1, here.number - LINES); n--) {
      const r = plain(n);
      if (!r) break;
      rows.unshift(r);
      at++;
    }
    for (let n = here.number + 1; mid && n <= Math.min(doc.lines, here.number + LINES); n++) {
      const r = plain(n);
      if (!r) break;
      rows.push(r);
    }
    // The column j and k aim for: vim's own, when the last motion kept one (null: the line's end).
    const vim = view.cm.state.vim, last = vim.lastMotion?.name, col = head - here.from;
    const want = last === 'moveByLines' || last === 'moveToEol' ? vim.lastHPos : col;
    // j and k also go onto and off other lines, where the cursor lands beside no Markdown that Live Preview
    // would show or hide for it: by the same row numbers, each with its letter's place.
    const lands = {}, from = mid ?? letterAt(view, here, head);
    if (!mid && from) lands[at] = from;
    for (const step of from && apart(lineEl(view, here)) ? [-1, 1] : []) {
      // Leaving a line hides its Markdown again: it may wrap less, or draw something, above the lines below.
      if (step > 0 && !quietAt(view, here, head) && (/!\[|[$<|]/.test(here.text) || view.coordsAtPos(here.from, 1)?.top !== view.coordsAtPos(here.to, -1)?.top)) continue;
      for (let i = step, n; (n = here.number + i) >= 1 && n <= doc.lines && Math.abs(i) <= LINES; i += step) {
        if (rows[at + i]) continue;
        const line = doc.line(n), r = lineEl(view, line)?.getBoundingClientRect();
        const spot = r && r.top >= box.top && r.bottom <= box.bottom && quietAt(view, line, line.from + Math.min(want ?? Infinity, Math.max(line.length - 1, 0)));
        if (!spot) break;
        lands[at + i] = spot;
      }
    }
    return { rows, lands, at, col, want, head, cur: ids.get(cur) };
  }

  // Not in a block that Live Preview draws while the cursor is elsewhere (coming or going changes its height).
  // A callout goes on to the next blank line, whatever the lines in between look like.
  const BLOCK = '[class*="HyperMD-quote"], [class*="HyperMD-codeblock"], [class*="HyperMD-table"], .HyperMD-callout';
  function apart(el) {
    for (let e = el; e && !e.matches('.HyperMD-empty-line'); e = e.previousElementSibling) if (!e.matches('.cm-line') || e.matches(BLOCK)) return false;
    return true;
  }

  // Whether the page shows the note's text as written at `p`.
  function shows(view, p) {
    const { node, offset } = view.domAtPos(p);
    return node.nodeType === 3 && view.state.sliceDoc(p - offset, p - offset + node.length) === node.data;
  }
  // The letter at `p` on `line`, by its text node; an empty line has none.
  function letterAt(view, line, p) {
    const el = lineEl(view, line), { node, offset } = view.domAtPos(p);
    if (!line.length) return el && ids.get(el) && !el.textContent ? { from: line.from, col: 0, id: ids.get(el), text: '' } : null;
    return el && ids.get(node) && shows(view, p) ? { from: line.from, col: p - line.from, id: ids.get(node), off: offset } : null;
  }
  // The same, if the cursor can come there without the text moving: no Markdown is hidden right before it, or
  // around it (in bold, a link or code), and none that shows for a cursor anywhere on the line.
  function quietAt(view, line, p) {
    const to = letterAt(view, line, p), el = lineEl(view, line);
    if (!to || !apart(el) || /^\s*#{1,6}\s/.test(line.text)) return null;
    if (!line.length || (el.textContent === line.text && !el.querySelector(INLINE))) return to;
    if (/\\/.test(line.text) || (to.off === 0 && p > line.from && !shows(view, p - 1))) return null;
    for (let e = view.domAtPos(p).node.parentElement; e !== el; e = e.parentElement) if (![...e.classList].every(c => /^(list-|cm-(list-|hmd-list-|indent-|formatting(-list|$)))/.test(c))) return null;
    return to;
  }

  // The relay calls ack(viewer, seq) once the page has handled that viewer's input `seq`; each
  // viewer numbers its own input. For an input the viewer guessed it first calls hold(viewer,
  // seq): changes in between are held back and sent with the ack, in one message, so the viewer
  // swaps its guess for Obsidian's answer without drawing both.
  const inputs = new Map();  // viewer -> { holding, applied, acked, timer, event }
  // The page may have handled a held key well before the relay's ack for it runs. What is sent then shows
  // the key's effect and must ack it as well, or the viewer draws it a second time.
  addEventListener('keydown', e => { for (const x of inputs.values()) x.event ??= e; }, true);
  const handled = x => { if (x.event?.defaultPrevented) x.applied = Math.max(x.applied, x.holding); };
  let held = [], flushing = false;
  const busy = () => [...inputs.values()].some(x => x.holding > x.acked);
  function hold(viewer, seq) {
    if (!inputs.has(viewer)) inputs.set(viewer, { holding: 0, applied: 0, acked: 0 });
    const x = inputs.get(viewer);
    handled(x);
    x.event = null;
    x.holding = Math.max(x.holding, seq);
    clearTimeout(x.timer);
    // An ack that never comes must not hold the page's changes back for good.
    x.timer = setTimeout(() => ack(viewer, x.holding), 500);
  }
  function ack(viewer, seq) {
    if (!inputs.has(viewer)) inputs.set(viewer, { holding: 0, applied: 0, acked: 0 });
    const x = inputs.get(viewer);
    x.applied = Math.max(x.applied, seq);
    if (flushing) return;
    flushing = true;
    // CodeMirror draws its cursors and selection in the next frame.
    requestAnimationFrame(() => setTimeout(flush, 0));
  }
  function flush() {
    flushing = false;
    const ops = [...held, ...collect(observer.takeRecords()), ...rowOps(), ...blockOps()];
    held = [];
    const acks = {};
    for (const [viewer, x] of inputs) {
      handled(x);
      if (x.applied > x.acked) acks[viewer] = x.acked = x.applied;
      if (x.holding <= x.acked) { clearTimeout(x.timer); inputs.delete(viewer); }
    }
    const c = caret(), gate = vimGate();
    caretSent = JSON.stringify(c);
    gateSent = JSON.stringify(gate);
    emit({ type: 'ops', ops: [...ops, { op: 'caret', c }], acks, gate });
  }
  document.addEventListener('selectionchange', () => caretSoon());
  document.addEventListener('focusin', () => caretSoon());
  document.addEventListener('focusout', () => caretSoon());

  function collect(recs) {
    const dirty = new Set(), dropped = [], later = [], ops = [];
    for (const r of recs) {
      if (r.type === 'childList') {
        dirty.add(r.target);
        for (const n of r.removedNodes) if (!n.isConnected) forget(n, dropped);
      } else {
        later.push(r);
      }
    }
    for (const p of dirty) {
      const id = ids.get(p);
      if (!id || !p.isConnected) continue;
      if (p.tagName === 'STYLE') ops.push({ op: 'css', id, css: cssOf(p.sheet) });
      else ops.push({ op: 'kids', id, c: [...p.childNodes].map(ser).filter(Boolean) });
    }
    for (const r of later) {
      const n = r.target, id = ids.get(n);
      if (!id || !n.isConnected) continue;
      if (r.type === 'attributes') {
        if (r.attributeName.startsWith('on')) continue;
        const v = n.getAttribute(r.attributeName);
        ops.push({ op: 'attr', id, name: r.attributeName, v: v === null ? null : attrValue(n, r.attributeName, v) });
      } else if (n.parentNode && n.parentNode.tagName === 'STYLE') {
        const sid = ids.get(n.parentNode);
        if (sid) ops.push({ op: 'css', id: sid, css: cssOf(n.parentNode.sheet) });
      } else {
        ops.push({ op: 'text', id, t: n.data });
      }
    }
    if (dropped.length) ops.push({ op: 'drop', ids: dropped });
    return ops;
  }
  // Browsers do not all give a line the height it has here (dividers, table columns, scripts drawn in
  // another font), and below such a line everything placed by this page's coordinates would be off: vim's
  // cursor, clicks. So the copy gives each line of a note the height it has here.
  let rowSent = new WeakMap();
  function rowOps() {
    const rows = [];
    for (const el of document.querySelectorAll('.cm-content > :not(.cm-gap)')) {
      const id = ids.get(el), h = el.getBoundingClientRect().height;
      if (!id || !h || rowSent.get(el) === h) continue;
      rowSent.set(el, h);
      rows.push([id, h]);
    }
    return rows.length ? [{ op: 'rows', rows }] : [];
  }
  const observer = new MutationObserver(recs => {
    held.push(...collect(recs));
    // While a viewer scrolls, CodeMirror draws new lines and then shifts the scroll by what it had
    // misjudged their height, all in one frame: sent once that frame is done, in one message, or the
    // viewer would show the text out of place in between.
    if (performance.now() < scrollingUntil) releasing ??= setTimeout(release, 0);
    else release();
    caretSoon();
  });
  let releasing = null;
  function release() {
    clearTimeout(releasing);
    releasing = null;
    if (busy()) return;  // the ack takes them along
    if (performance.now() < scrollingUntil) scrolled.add(scrolling);
    const ops = [...held, ...rowOps(), ...blockOps(), ...scrollOps()];
    held = [];
    if (ops.length) emit({ type: 'ops', ops });
  }
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });

  document.addEventListener('input', e => {
    const id = ids.get(e.target);
    if (id && FORM.has(e.target.tagName)) {
      vals.set(e.target, e.target.value);
      held.push({ op: 'val', id, v: e.target.value });
      release();
    }
  }, true);
  // A value set from code (PDF++'s zoom and page boxes) fires no event and no mutation.
  setInterval(() => {
    const ops = [];
    for (const el of document.querySelectorAll('input, textarea, select')) {
      const id = ids.get(el);
      if (id && vals.get(el) !== el.value) { vals.set(el, el.value); ops.push({ op: 'val', id, v: el.value }); }
    }
    if (ops.length) emit({ type: 'ops', ops });
  }, 500);

  // Scroll moves no DOM, so it is sent on its own, at most once per frame per element.
  const scrolled = new Set();
  let scrollTimer = null;
  // Each says where the element is, and for the viewer that scrolled it last, where it was before: the
  // same place if this is only that viewer's own scroll, another if Obsidian moved it from there.
  function scrollOps() {
    const ops = [];
    for (const el of scrolled) {
      const id = ids.get(el), s = [el.scrollTop, el.scrollLeft], p = placed.get(el);
      if (p) placed.set(el, { at: s, viewer: p.viewer });
      if (id) ops.push({ op: 'scroll', id, s, by: p?.viewer, from: p?.at });
    }
    scrolled.clear();
    return ops;
  }
  document.addEventListener('scroll', e => {
    scrolled.add(e.target === document ? document.scrollingElement : e.target);
    scrollTimer ??= setTimeout(() => {
      scrollTimer = null;
      const ops = scrollOps();
      if (ops.length) emit({ type: 'ops', ops });
      caretSoon();
    }, 16);
  }, true);

  setInterval(() => {
    const ops = [];
    const sig = adoptedSignature();
    if (sig !== adoptedSig) { adoptedSig = sig; ops.push({ op: 'sheets', sheets: adoptedCss() }); }
    for (const st of document.querySelectorAll('style')) {
      const id = ids.get(st), count = ruleCount(st.sheet);
      if (id && styleCounts.get(st) !== count) {
        styleCounts.set(st, count);
        ops.push({ op: 'css', id, css: cssOf(st.sheet) });
      }
    }
    if (ops.length) emit({ type: 'ops', ops });
  }, 1000);

  // Scrolling over the network lags by a round trip, so the viewer scrolls its copy at once and the
  // real page follows; CodeMirror then renders the lines that came into view.
  const placed = new WeakMap();  // element a viewer scrolled -> where it is since, and which viewer
  let scrolling = null, scrollingUntil = 0;  // the element a viewer scrolled last, and until when it counts as scrolling
  const scrollTo = (id, top, left, viewer) => {
    const el = byId.get(id);
    if (!el) return;
    el.scrollTop = top;
    el.scrollLeft = left;
    placed.set(el, { at: [top, left], viewer });
    scrolling = el;
    scrollingUntil = performance.now() + 300;
  };
  // Just after a scroll the two pages can show other text at the same scroll position, because CodeMirror is still
  // finding out how high the new lines are. So a press comes with its line, which is first put where the viewer
  // has it: after a frame, in which those lines are drawn, and again if that changed their heights. A line that was
  // out of reach meanwhile has been drawn anew, so it is known by its text.
  const align = async (id, top, text) => {
    const box = scrolling, off = el => el.getBoundingClientRect().top - top;
    for (let tries = 3; tries && performance.now() < scrollingUntil; tries--) {
      await new Promise(r => { requestAnimationFrame(r); setTimeout(r, 50); });
      const line = byId.get(id) ?? [...box.querySelectorAll('.cm-content > *')].filter(l => l.textContent.slice(0, 200) === text)
        .sort((a, b) => Math.abs(off(a)) - Math.abs(off(b)))[0];
      if (!line || !box.contains(line) || Math.abs(off(line)) < 1) return;
      box.scrollTop += off(line);
    }
  };

  // Chromium's scrollbars take 12px from the text; Firefox's and macOS's overlay it, so lines would
  // wrap differently in the copy and the cursor, selection and clicks would land off the text. No
  // browser can match a given scrollbar width, so none get one (the rule reaches the copy as well).
  const noScrollbars = document.createElement('style');
  noScrollbars.textContent = '* { scrollbar-width: none !important; } ::-webkit-scrollbar { display: none !important; }';
  // Obsidian rebuilds its <head> while it starts up, so it is put back whenever it goes missing.
  const keepNoScrollbars = () => { if (!noScrollbars.isConnected) document.head.append(noScrollbars); };
  keepNoScrollbars();
  setInterval(keepNoScrollbars, 1000);

  // The canvases on screen and the part of each that shows: a canvas's picture is not in the DOM,
  // so the relay sends that area as an image (see canvasFrames there).
  const canvases = () => [...document.querySelectorAll('canvas')].map(c => {
    const id = ids.get(c), r = c.getBoundingClientRect();
    const x = Math.max(r.left, 0), y = Math.max(r.top, 0);
    const w = Math.min(r.right, innerWidth) - x, h = Math.min(r.bottom, innerHeight) - y;
    return id !== undefined && w >= 1 && h >= 1 && c.checkVisibility()
      && { id, x, y, w, h, l: x - r.left, t: y - r.top };
  }).filter(Boolean);

  window.__mirror = { snapshot, scrollTo, align, hold, ack, canvases };
  snapshot();
})();
