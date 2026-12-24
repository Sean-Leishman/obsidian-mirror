// Rebuilds Obsidian's page inside the iframe from the relay's snapshot + change stream.
import { gateOf, verdict, motion, within } from './gate.js';

// One frame per Obsidian window (see Windows below); these name the one being drawn into.
let frame = document.getElementById('view'), doc, win;
let nodes = new Map();
const idOf = new WeakMap();
let scrolls = [];

function build(o) {
  if (o.ref) return nodes.get(o.ref);
  if ('t' in o) {
    const n = doc.createTextNode(o.t);
    nodes.set(o.id, n);
    idOf.set(n, o.id);
    return n;
  }
  const n = o.ns ? doc.createElementNS(o.ns, o.tag) : doc.createElement(o.tag);
  for (const [k, v] of Object.entries(o.a)) {
    try { n.setAttribute(k, v); } catch {}
  }
  nodes.set(o.id, n);
  idOf.set(n, o.id);
  if ('css' in o) n.textContent = o.css;
  else for (const c of o.c) { const k = build(c); if (k) n.appendChild(k); }
  if ('v' in o) n.value = o.v;
  if (o.s) scrolls.push([n, o.s]);
  return n;
}

const sheetsFrom = list => list.map(css => {
  const s = new win.CSSStyleSheet();
  s.replaceSync(css);
  return s;
});
// The copy must not react to input itself: no local selection or caret, only what Obsidian draws.
// Chromium on Linux may round letter widths to whole pixels, which Obsidian's headless page does not:
// text in headings and tags would drift off the cursor.
const INERT = `* { user-select: none !important; caret-color: transparent !important; text-rendering: geometricPrecision !important; }
  .mirror-caret { position: fixed; width: 2px; pointer-events: none; z-index: 2147483647; animation: mirror-blink 1.2s steps(1) infinite; }
  .mirror-sel { position: fixed; pointer-events: none; z-index: 2147483646; }
  @keyframes mirror-blink { 50% { opacity: 0; } }
  @keyframes mirror-blink2 { 50% { opacity: 0; } }
  /* With scripts off a canvas shows its fallback content; its picture comes as a background. */
  canvas { color: transparent !important; text-shadow: none !important; }
  canvas > * { visibility: hidden !important; }
  @supports (-moz-appearance: none) {
    /* Firefox resolves this 100% against the auto-height cell as 0, collapsing every table row. */
    .markdown-source-view.mod-cm6 .cm-table-widget .table-cell-wrapper { height: auto; }
    /* Chromium shows number arrows only on hover; Firefox's always-on ones hide narrow values (PDF++ zoom). */
    input[type=number] { -moz-appearance: textfield; }
  }`;
// The server's font files under the names Obsidian asks for (see /fonts.css in the relay).
// A sheet can only be adopted by the document it was made for, so each frame has its own.
let fontsCss = '';
const adopt = c => { c.doc.adoptedStyleSheets = [...c.sheets, ...c.fonts, ...c.inert]; };
const setSheets = list => { cur.sheets = sheetsFrom(list); adopt(cur); };
const loadFonts = () => fetch('/fonts.css').then(r => r.ok ? r.text() : '').then(css => {
  // Set again, the same sheet would have the browser fetch the fonts again.
  if (css === fontsCss) return;
  fontsCss = css;
  for (const c of [initial, ...copies.values()]) {
    if (!c.inert) continue;
    const back = cur;
    use(c);
    c.fonts = sheetsFrom([css]);
    use(back);
    adopt(c);
  }
}).catch(() => {});

// Where Obsidian's report last put an element here: the scroll event that follows must not be sent back.
const appliedScrolls = new WeakMap();
const posKey = (top, left) => `${top},${left}`;
const near = (a, b) => Math.abs(a[0] - b[0]) < 1 && Math.abs(a[1] - b[1]) < 1;

// The element last scrolled here by hand. Obsidian is told where it will be a round trip from now, at most
// one view ahead (it draws about that much around the view), so new lines arrive in time; once it stops,
// or before any other input, where it really is.
let hand = null;  // { n, id, top, at, early: Obsidian was told a place ahead of it }
function ahead(n, id) {
  const now = performance.now(), dt = hand?.n === n ? now - hand.at : Infinity;
  const lead = dt < 100 ? (n.scrollTop - hand.top) / Math.max(dt, 8) * ((srtt ?? 0) + 16) : 0;
  const me = hand = { n, id, top: n.scrollTop, at: now, early: true }, view = n.clientHeight;
  setTimeout(() => { if (hand === me) settle(); }, 80);
  return Math.max(0, Math.min(n.scrollTop + Math.max(-view, Math.min(lead, view)), n.scrollHeight - view));
}
function settle() {
  if (!hand?.early) return;
  hand.early = false;
  if (nodes.get(hand.id) === hand.n) post({ kind: 'scroll', id: hand.id, top: hand.n.scrollTop, left: hand.n.scrollLeft });
}

// CodeMirror guesses the height of lines not drawn yet, and once they are drawn shifts its scroll by what
// it had wrong, to keep the text in view in place. That fits only where Obsidian is; this copy, scrolled on
// since, keeps the text in its own view in place: `hold` before a message is applied, `keep` after.
let held = null;
function hold() {
  if (!hand?.n.isConnected || !hand.n.classList.contains('cm-scroller') || performance.now() - hand.at > 200 + (srtt ?? 0)) return null;
  const n = hand.n, b = n.getBoundingClientRect(), e = doc.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
  if (!e || !n.contains(e) || e.closest('.cm-gap') || e.offsetHeight > n.clientHeight) return null;
  return { n, e, y: e.getBoundingClientRect().top };
}
function keep() {
  const d = held?.e.isConnected ? held.e.getBoundingClientRect().top - held.y : 0;
  if (d) { held.n.scrollTop += d; hand.top = held.n.scrollTop; }
  held = null;
}

// Scroll positions only stick once the element is laid out, so not before its page's stylesheets are in.
const loading = new Map();  // document -> its latest load
function applyScrolls() {
  const pending = scrolls.filter(([n]) => !loading.has(n.ownerDocument));
  scrolls = scrolls.filter(([n]) => loading.has(n.ownerDocument));
  requestAnimationFrame(() => {
    for (const [n, [top, left], from] of pending) {
      if (from) {
        n.scrollTop += top - from[0];
        n.scrollLeft += left - from[1];
        if (hand?.n === n) hand.top = n.scrollTop;
        continue;
      }
      if (hand?.n === n) hand = null;
      n.scrollTop = top;
      n.scrollLeft = left;
      appliedScrolls.set(n, posKey(n.scrollTop, n.scrollLeft));
    }
  });
}

// Obsidian's text caret, sent by the agent (see caret() there). One element, moved: Firefox lays the
// whole page out again for an element added to it, which made every typed key late. Switching
// between two identical blinks restarts the blink, so the caret stays solid while typing.
let caretEl = null, serverCaret = null, blink = false;
// Elements of the copy's own, kept on the page and reused (see drawCaret).
function overlay(el, className) {
  if (el?.isConnected && el.ownerDocument === doc) return el;
  el = doc.createElement('div');
  el.className = className;
  doc.documentElement.append(el);
  return el;
}
function drawCaret(c) {
  if (!c) { if (caretEl) caretEl.style.display = 'none'; return; }
  caretEl = overlay(caretEl, 'mirror-caret');
  blink = !blink;
  caretEl.style.cssText = `left:${c.x}px;top:${c.y}px;height:${c.h}px;background:${c.color};animation-name:mirror-blink${blink ? '' : '2'}`;
}

const rowHeights = new WeakMap();  // a note's line -> its height in Obsidian (see rowOps in the agent)
const apply = {
  // Children that stay are left in place: one taken out and put back loses every scroll position inside
  // it, and a tooltip is a new child of <body>, next to all the panes.
  kids: ({ id, c }) => {
    const p = nodes.get(id);
    if (!p) return;
    const want = new Set(c.map(build).filter(Boolean));
    for (const k of [...p.childNodes]) if (!want.has(k)) k.remove();
    let at = p.firstChild;
    for (const k of want) {
      if (k === at) at = at.nextSibling;
      else p.insertBefore(k, at);
    }
  },
  attr: ({ id, name, v }) => {
    const n = nodes.get(id);
    if (!n) return;
    try { v === null ? n.removeAttribute(name) : n.setAttribute(name, v); } catch {}
    if (name === 'style') { showPicture(n); if (rowHeights.has(n)) n.style.height = rowHeights.get(n); }
  },
  // Vim's block cursor and the letter it is on (see blockOf in the agent).
  block: op => {
    const el = nodes.get(cur.block?.cur);
    if (el) el.style.translate = '';
    cur.block = op.block;
  },
  rows: ({ rows }) => {
    for (const [id, h] of rows) {
      const n = nodes.get(id);
      if (!n) continue;
      rowHeights.set(n, `${h}px`);
      n.style.height = `${h}px`;
    }
  },
  text: ({ id, t }) => { const n = nodes.get(id); if (n) n.data = t; },
  css: ({ id, css }) => { const n = nodes.get(id); if (n) n.textContent = css; },
  val: ({ id, v }) => { const n = nodes.get(id); if (n) n.value = v; },
  // This viewer's own scroll comes back only as an echo: applying it mid-scroll would jump back to
  // where the scroll was.
  scroll: ({ id, s, by, from }) => {
    const n = nodes.get(id);
    if (!n || (by === viewer && near(s, from))) return;
    // Moved by Obsidian from where this copy still is, or by another viewer: this copy goes there too.
    if (by !== viewer || near([n.scrollTop, n.scrollLeft], from)) { held = null; scrolls.push([n, s]); }
    // Scrolled on since: shifted by as much, unless the text in view is held in place.
    else if (!held) scrolls.push([n, s, from]);
  },
  sheets: ({ sheets }) => setSheets(sheets),
  caret: ({ c }) => setCaret(serverCaret = c),
  drop: ({ ids }) => { for (const id of ids) nodes.delete(id); },
};

const events = new EventSource('/events');
// A stream refused by the login proxy (session gone) or a restarting relay closes for good; a
// full reload is what lets the login page take over, and then brings back a fresh snapshot.
const reload = () => setTimeout(() => location.reload(), 2000);
events.onerror = () => { if (events.readyState === EventSource.CLOSED) reload(); };
events.onmessage = e => {
  const t0 = performance.now();
  try {
    const msg = JSON.parse(e.data);
    if (!('w' in msg)) onMessage(msg);
    else if (msg.w === active) onMessage(msg.m);
    else behind(msg.w, msg.m);
    showTitle();
  } finally { work(performance.now() - t0); }
};
const showTitle = () => { if (doc.title && document.title !== doc.title) document.title = doc.title; };
// The note under a hidden frame says what it waits for once the wait is long.
setTimeout(() => { if (!initial.styled) document.getElementById('loading').textContent = 'Still waiting for Obsidian. It may be starting, or downloading on its first run.'; }, 10000);
let run = null;
function onMessage(msg) {
  if (msg.type === 'viewport') {
    // The relay was restarted: it may serve another client by now, and does not know this window's size.
    if (run && msg.run && msg.run !== run) return location.reload();
    run ??= msg.run;
    return fit(msg);
  }
  if (msg.type === 'windows') return showWindows(msg.list);
  if (msg.type === 'pixels') return paint(msg);
  if (msg.type === 'snapshot') {
    guesses = [];
    undo = [];
    state = null;
    load(msg);
  } else {
    // Each window numbers its elements on its own: before its snapshot a change could land on
    // the wrong element.
    if (!cur.inert) return;
    unguess();
    held = hold();
    for (const op of msg.ops) apply[op.op]?.(op);
    keep();
    if (msg.acks?.[viewer]) answer(msg.acks[viewer], msg.gate);
    else if (msg.gate) state = msg.gate;
    guess();
    if (cur.block) setCaret(caretWant);  // tied to its letter once the page is laid out
    if (keyAt !== null) showLatency(performance.now() - keyAt);
  }
  applyScrolls();
}
function load(msg) {
  nodes = cur.nodes = new Map();
  cur.block = null;
  doc.replaceChild(build(msg.root), doc.documentElement);
  cur.inert ??= sheetsFrom([INERT]);
  if (!cur.fonts.length) cur.fonts = sheetsFrom([fontsCss]);
  setSheets(msg.sheets);
  loadFonts();
  cur.styled = true;
  reveal(cur);
}
// Until its stylesheets (app.css, through /res/) arrive, a copy is raw HTML: it stays hidden, with
// the loading note showing through, so a first load or a new window never flashes unstyled.
function reveal(c) {
  const links = [...c.doc.querySelectorAll('link[rel=stylesheet]')].filter(l => !l.sheet);
  const loaded = links.map(l => new Promise(r => { l.addEventListener('load', r, { once: true }); l.addEventListener('error', r, { once: true }); }));
  const all = Promise.race([Promise.all(loaded), new Promise(r => setTimeout(r, 3000))]);
  loading.set(c.doc, all);
  all.then(() => {
    c.frame.classList.remove('unstyled');
    if (loading.get(c.doc) !== all) return;
    loading.delete(c.doc);
    applyScrolls();
  });
}

// A canvas's picture, which the DOM copy cannot carry: the relay sends the part on screen as an
// image, at l, t in the canvas, w by h. A canvas in a page without scripts (the copy) never shows
// a bitmap, only its fallback content, so the picture is drawn as its CSS background.
const painting = new WeakMap(), pictures = new WeakMap();
function paint({ id, src, l, t, w, h }) {
  const n = nodes.get(id);
  if (!cur.inert || n?.tagName !== 'CANVAS') return;
  // Decoded first, so the old picture stays until the new one can replace it.
  const img = new Image();
  painting.set(n, img);
  img.onload = () => {
    if (painting.get(n) !== img) return;  // a newer frame is on its way
    pictures.set(n, { src, l, t, w, h });
    showPicture(n);
  };
  img.src = src;
}
function showPicture(n) {
  const p = pictures.get(n);
  if (p) Object.assign(n.style, { backgroundImage: `url("${p.src}")`, backgroundPosition: `${p.l}px ${p.t}px`, backgroundSize: `${p.w}px ${p.h}px`, backgroundRepeat: 'no-repeat' });
}

// ---- Windows: each of Obsidian's windows (Settings opens in its own) is drawn into a frame of its
// own, all kept up to date, one shown: switching needs nothing from the network (Main's snapshot is
// about 1 MB), and a hidden frame keeps its styles and scroll positions.
const copies = new Map();
const makeCopy = f => {
  // An empty frame has no doctype, so it would lay out in quirks mode, where a line without text (a
  // code fence Live Preview hides) is shorter than in Obsidian and all the text below it is too high.
  f.contentDocument.open();
  f.contentDocument.write('<!doctype html>');
  f.contentDocument.close();
  return { frame: f, doc: f.contentDocument, win: f.contentWindow, nodes: new Map(), sheets: [], fonts: [], inert: null, caret: null, caretEl: null, selEls: [] };
};
const initial = makeCopy(frame);
let cur;
function use(c) { cur = c; ({ frame, doc, win, nodes } = c); }
use(initial);
function copyFor(w) {
  if (copies.has(w)) return copies.get(w);
  let c = initial;
  if ([...copies.values()].includes(initial)) {
    const f = document.createElement('iframe');
    f.setAttribute('sandbox', 'allow-same-origin');
    f.className = 'behind unstyled';
    document.body.insertBefore(f, initial.frame.nextSibling);
    c = makeCopy(f);
    wire(c.win);
    if (shown) fit(shown, f);
  }
  copies.set(w, c);
  return c;
}
// A window not shown: its changes are applied to its frame all the same.
function behind(w, msg) {
  const c = msg.type === 'snapshot' ? copyFor(w) : copies.get(w);
  if (!c) return;
  const back = cur;
  use(c);
  if (msg.type === 'snapshot') load(msg);
  else if (msg.type === 'pixels') paint(msg);
  else if (c.inert) for (const op of msg.ops) op.op === 'caret' ? c.caret = op.c : apply[op.op]?.(op);
  applyScrolls();
  use(back);
}

// Obsidian has one window, sized by whichever viewer was used last (see claim). A viewer whose window
// differs draws the page at Obsidian's size, scaled to fit: any other size would lay text out
// differently from where Obsidian puts the cursor, the selection and clicks.
let shown = null;
// The height there is for Obsidian. A phone's keyboard covers the page without making it shorter: only the
// visual viewport says so (zoomed in with two fingers it is smaller too, and that is no reason to resize).
const room = () => (visualViewport.scale > 1.01 ? innerHeight : Math.round(visualViewport.height)) - tabsEl.offsetHeight;
function fit({ width, height }, ...frames) {
  shown = { width, height };
  const s = Math.min(innerWidth / width, room() / height);
  for (const f of frames.length ? frames : document.querySelectorAll('iframe')) {
    f.style.width = `${width}px`;
    f.style.height = `${height}px`;
    f.style.transform = s === 1 ? '' : `scale(${s})`;
  }
}
const sendViewport = () => fetch('/viewport', {
  method: 'POST',
  body: JSON.stringify({ width: innerWidth, height: room() }),
});

// Using this device takes the size back from another one.
let claimed = 0;
function claim(e) {
  // Browsers also report a resting mouse when the page under it changes, as it does when another device takes over.
  if (e.type === 'mousemove' && !e.movementX && !e.movementY) return;
  if (document.hidden || !shown || performance.now() - claimed < 1000) return;
  if (shown.width === innerWidth && shown.height === room()) return;
  claimed = performance.now();
  sendViewport();
}
document.addEventListener('visibilitychange', claim);

// ---- Obsidian's windows (Settings opens in its own) as tabs above the copy, one shown at a time. ----
const tabsEl = document.getElementById('tabs');
let windows = [], active = null;
function showWindows(list) {
  const known = new Set(windows.map(w => w.id)), first = active === null;
  windows = list;
  const opened = list.filter(w => !known.has(w.id)).at(-1);
  if (first) { active = list[0]?.id ?? null; if (active) use(copyFor(active)); }
  else if (!list.some(w => w.id === active)) switchTo(list[0]?.id);  // its window closed
  // A new window is shown at once, as on the desktop; its snapshot comes by itself, once the
  // relay has put the agent in it.
  else if (opened) switchTo(opened.id, true);
  for (const [w, c] of copies) {
    if (list.some(l => l.id === w)) continue;
    copies.delete(w);
    if (c !== initial) c.frame.remove();
  }
  const hidden = list.length < 2, changed = tabsEl.hidden !== hidden;
  tabsEl.hidden = hidden;
  drawTabs();
  if (changed) { sendViewport(); if (shown) fit(shown); }
}
function drawTabs() {
  tabsEl.replaceChildren(...windows.map(w => {
    const b = document.createElement('button');
    b.textContent = w.title;
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', w.id === active);
    b.onclick = () => switchTo(w.id);
    return b;
  }));
}
function switchTo(id, opened = false) {
  if (!id || id === active) return;
  Object.assign(cur, { caret: serverCaret, caretEl, selEls });
  active = id;
  guesses = [];
  undo = [];
  state = null;
  const to = copyFor(id);
  if (!to.inert && !opened) post({ kind: 'snapshot' });
  for (const c of copies.values()) c.frame.classList.toggle('behind', c !== to);
  use(to);
  ({ caretEl, selEls } = to);
  setCaret(serverCaret = to.caret);
  drawTabs();
  showTitle();
}
let resizeTimer;
const resized = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(sendViewport, 150); };
addEventListener('resize', resized);
// iOS also pushes the page up to show what is typed in; at its new size all of it fits.
visualViewport.addEventListener('resize', () => { scrollTo(0, 0); resized(); });
sendViewport();

// ---- Input: replay what happens here on the real app, in order, over one WebSocket. ----
// Acks of numbered input (see Prediction) go to every viewer; each takes the ones under its own name.
const viewer = Math.random().toString(36).slice(2, 10);
let socket = null;
let outbox = [];
let refused = 0;
function connectInput() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/input?v=${viewer}`);
  ws.onopen = () => { refused = 0; socket = ws; flush(); };
  ws.onclose = () => {
    if (socket === ws) socket = null;
    // Repeated refusals mean the login is gone; a reload goes through the login page.
    if (++refused >= 3) reload();
    else setTimeout(connectInput, 500);
  };
}
connectInput();

function flush() {
  if (socket?.readyState !== WebSocket.OPEN || !outbox.length) return;
  socket.send(JSON.stringify(outbox));
  outbox = [];
}

// Only the latest pointer position, and the latest scroll of each element, matter: those go once
// a frame. Anything else goes at once, after them, so a click lands where the pointer last was.
const latest = new Map();
let tick = null;
const takeLatest = () => { outbox.push(...latest.values()); latest.clear(); };
const soon = () => { tick ??= requestAnimationFrame(() => { tick = null; if (!pressed) { takeLatest(); flush(); } }); };
// The press of a click under way: until the pointer moves off or the button goes up, scrolls wait. Browsers glide
// on for some 200 ms after the wheel, and text moving under a held button would be selected.
let pressed = null;
function post(ev) {
  ev.w = active;
  if (pressed && ev.type === 'mouseMoved') {
    if (ev.buttons && Math.hypot(ev.x - pressed.x, ev.y - pressed.y) < 4) return;
    pressed = null;
  }
  if (ev.type === 'mouseMoved' || ev.kind === 'scroll') {
    latest.set(ev.kind === 'scroll' ? ev.id : 'pointer', ev);
    soon();
    return;
  }
  const click = pressed && ev.type === 'mouseReleased';
  pressed = ev.type === 'mousePressed' ? ev : null;
  if (!click) { settle(); takeLatest(); }
  outbox.push(ev);
  flush();
  if (click) { settle(); soon(); }
}

const mods = e => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
const BUTTONS = ['left', 'middle', 'right', 'back', 'forward'];
// The frame is the same size as Obsidian's page, so frame coordinates are page coordinates.
const mouse = (e, type, extra = {}) => post({
  kind: 'mouse', type, x: e.clientX, y: e.clientY, modifiers: mods(e), buttons: e.buttons, ...extra,
  ...(type !== 'mouseMoved' && { seq: blind = number() }),
});

const stop = e => e.preventDefault();
function wire(win) {
  const doc = win.document;
  // A press on a note names the line it is on, or the table, and where that is here (see align in the agent).
  win.addEventListener('mousedown', e => {
    const line = e.target.closest('.cm-content > :not(.cm-content .cm-content > *)');
    mouse(e, 'mousePressed', { button: BUTTONS[e.button], clickCount: e.detail || 1, line: line && [idOf.get(line), line.getBoundingClientRect().top, line.textContent.slice(0, 200)] });
  }, true);
  win.addEventListener('mouseup', e => mouse(e, 'mouseReleased', { button: BUTTONS[e.button], clickCount: e.detail || 1 }), true);
  win.addEventListener('mousemove', e => mouse(e, 'mouseMoved', { button: e.buttons & 1 ? 'left' : e.buttons & 2 ? 'right' : 'none' }), true);
  // The wheel scrolls this copy at once (see the scroll listener); only Ctrl+wheel, Obsidian's zoom,
  // goes to the app, and the wheel over a canvas (Graph view zooms with it).
  win.addEventListener('wheel', e => {
    if (!e.ctrlKey && e.target.tagName !== 'CANVAS') return;
    e.preventDefault();
    const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? win.innerHeight : 1;
    mouse(e, 'mouseWheel', { deltaX: e.deltaX * k, deltaY: e.deltaY * k });
  }, { capture: true, passive: false });
  win.addEventListener('scroll', e => {
    // A hidden window's frame only scrolls by Obsidian's reports, and ids are per window.
    if (win !== cur.win) return;
    const n = e.target === doc ? doc.scrollingElement : e.target;
    // The caret and selection are drawn over the page, so they move with it by hand.
    if (caretWant) setCaret(caretWant);
    const id = idOf.get(n), pos = posKey(n.scrollTop, n.scrollLeft);
    if (!id || appliedScrolls.get(n) === pos) return;
    appliedScrolls.delete(n);  // scrolled away by hand: coming back to that place is news to Obsidian
    post({ kind: 'scroll', id, top: ahead(n, id), left: n.scrollLeft });
  }, true);
  // Links, menus, drags and form controls in the copy would act locally; the real app handles them.
  for (const t of ['click', 'auxclick', 'dblclick', 'contextmenu', 'dragstart', 'drop', 'submit', 'beforeinput']) win.addEventListener(t, stop, true);
  keysFrom(win);
}

let keyAt = null;
const latencyEl = location.hash.includes('stats') ? document.body.appendChild(Object.assign(document.createElement('div'), {
  style: 'position:fixed;right:8px;bottom:28px;padding:2px 6px;font:12px monospace;background:#000a;color:#0f0;pointer-events:none',
})) : null;
function showLatency(ms) {
  keyAt = null;
  if (ms) tally.unguessed.push(Math.round(ms));
  if (!latencyEl) return;
  // How the guessing is going, to tell a slow link from keys that are not being guessed.
  const why = !showing ? 'off: round trip too short' : revoked ? 'paused: wrong guess' : state ? gateOf(state) : 'no state';
  latencyEl.textContent = `key→screen ${ms.toFixed(0)} ms · round trip ${srtt?.toFixed(0) ?? '?'} ms · guessed ${tally.guessed}/${tally.keys} · ${why}`;
}

function key(e, down) {
  if (e.isComposing || e.key === 'Process' || e.key === 'Dead') return;  // IME: sent whole on compositionend
  e.preventDefault();
  let text = '';
  if (down && e.key === 'Enter') text = '\r';
  else if (down && e.key.length === 1 && !e.ctrlKey && !e.metaKey) text = e.key;
  if (down && keyAt === null) keyAt = performance.now();
  const seq = down ? number() : undefined;
  if (down) predict(e, seq);
  if (down && guesses.at(-1)?.seq === seq) showLatency(0);
  post({
    kind: 'key', type: down ? (text ? 'keyDown' : 'rawKeyDown') : 'keyUp',
    key: e.key, code: e.code, windowsVirtualKeyCode: e.keyCode, nativeVirtualKeyCode: e.keyCode,
    modifiers: mods(e), text, unmodifiedText: text, autoRepeat: e.repeat, location: e.location, seq,
    guessed: down && guesses.at(-1)?.seq === seq,
  });
}
// Keys can arrive at a frame or, before it has focus, at this page.
function keysFrom(w) {
  for (const t of ['focus', 'mousemove', 'touchstart', 'keydown']) w.addEventListener(t, claim, true);
  w.addEventListener('keydown', e => key(e, true), true);
  w.addEventListener('keyup', e => key(e, false), true);
  w.addEventListener('compositionend', e => e.data && post({ kind: 'text', text: e.data, seq: blind = number() }), true);
}
wire(win);
keysFrom(window);

// ---- Prediction: draw a key at once when the vim gate (gate.js) says what it will do; Obsidian's
// answer replaces the guess a round trip later. The relay acks each numbered input once Obsidian
// has handled it, with the agent's report of what the next key will do (vimGate there).
// `#predict` in the URL guesses on any link; otherwise only on one slow enough to need it.
const force = location.hash.includes('predict');
let sent = 0, answered = 0, blind = 0;  // inputs: the last numbered, acked, and not guessed
const sentAt = new Map();
let state = null, srtt = null, showing = force, revoked = false;
let guesses = [];  // { seq, key, v }: keys drawn before their ack, oldest first
let undo = [];     // what takes the drawn guesses back off the copy
let caretMoved = false;
const tally = { keys: 0, guessed: 0, held: {}, unguessed: [], msgs: 0, workMs: 0, maxMs: 0, caretOff: [], paint: [] };  // for the #stats badge and /stats
// Diagnosis: what the guessing did here, every few seconds while keys are typed, for the relay's log.
setInterval(() => {
  if (!tally.keys) return;
  navigator.sendBeacon('/stats', JSON.stringify({
    viewer, ua: navigator.userAgent.slice(-40), srtt: Math.round(srtt), showing,
    screen: `${innerWidth}x${innerHeight}@${devicePixelRatio} frame ${frame.style.width}x${frame.style.height} ${frame.style.transform}`, ...tally,
  }));
  Object.assign(tally, { keys: 0, guessed: 0, held: {}, unguessed: [], msgs: 0, workMs: 0, maxMs: 0, caretOff: [], paint: [] });
}, 5000);

// Time spent drawing the relay's messages, to tell a slow browser from a slow server.
function work(ms) {
  tally.msgs++;
  tally.workMs += Math.round(ms);
  tally.maxMs = Math.max(tally.maxMs, Math.round(ms));
}

function number() {
  sentAt.set(++sent, performance.now());
  return sent;
}

function predict(e, seq) {
  const key = e.key === 'Backspace' ? 'BS' : e.key === 'Enter' || e.key.length === 1 ? e.key : null;
  let v = 'hold';
  // Only from a state Obsidian has reported after every key that was not guessed.
  let why = !key || e.ctrlKey || e.metaKey || e.altKey ? 'not a typed key' : !showing ? 'round trip short'
    : revoked ? 'wrong guess' : !state ? 'no state' : answered < blind ? 'waiting for an earlier key' : '';
  if (!why && gateOf(state) === 'motion' && (guesses.some(g => g.v === 'move') || (state.lines && (state.lines.rows.length || /^[jk]$/.test(key))))) {
    const from = guesses.every(g => g.v === 'move') && moved(state, guesses);
    v = from && step(key, from, state.lines) ? 'move' : 'hold';
    why = 'normal mode, motion gate';
  } else if (!why && (key !== 'Enter' || state.enter)) {
    const at = guesses.reduce((at, g) => reached(state.reach, at, g), state.reach?.at);
    const now = state.reach ? { ...state, reach: { ...state.reach, at } } : state;
    v = verdict(gateOf(now), key, now);
    if (gateOf(now) === 'motion' && within(state.reach, at, key) !== null) v = 'word';
    why = `${now.mode} mode, ${gateOf(now)} gate`;
  } else why ||= 'Enter outside normal mode';
  if (key) tally.keys++;
  if (v === 'hold') { tally.held[why] = (tally.held[why] ?? 0) + 1; blind = seq; return; }
  tally.guessed++;
  // From the key event's creation (so time it waited behind other work counts) until the frame
  // showing the guess has been drawn: what the eye sees.
  if (tally.paint.length < 40) requestAnimationFrame(() => setTimeout(() => tally.paint.push(Math.round(performance.now() - e.timeStamp)), 0));
  guesses.push({ seq, key, v });
  unguess();
  guess();
}

// Obsidian has handled every input up to `seq`, and `s` is what it reported after them.
function answer(seq, s) {
  const at = sentAt.get(seq);
  if (at !== undefined) {
    const rtt = performance.now() - at;
    srtt = srtt === null ? rtt : 0.875 * srtt + 0.125 * rtt;
    // As tether does: shown above 30 ms, and not again until below 20.
    showing = force || srtt > 30 || (showing && srtt >= 20);
  }
  for (const k of sentAt.keys()) if (k <= seq) sentAt.delete(k);
  const done = guesses.filter(g => g.seq <= seq);
  if (done.length && done.every(g => g.v === 'move') && state.lines && s.lines) {
    const p = moved(state, done);
    if (!p || lineOf(state.lines, p.row).from + p.col !== s.lines.head) revoked = true;
  }
  const typed = guesses.filter(g => g.seq <= seq && g.v === 'show');
  if (typed.length && typed.every(g => g.key !== 'BS' && g.key !== 'Enter') && s.at && !('i' in s.at)) {
    const node = nodes.get(s.at.id), text = typed.map(g => g.key).join('');
    if (!(node?.data ?? node?.value)?.slice(0, s.at.off ?? s.at.v).endsWith(text)) revoked = true;
  }
  if (revoked) { guesses = []; blind = sent; }
  guesses = guesses.filter(g => g.seq > seq);
  answered = Math.max(answered, seq);
  state = s;
  // A wrong guess stops the guessing until Obsidian has answered every key typed behind it.
  if (seq >= sent) revoked = false;
}

// Draws the guesses still waiting over Obsidian's state; a guess that no longer fits is dropped,
// with every guess behind it, and those keys wait for their ack like any other.
function guess() {
  if (!guesses.length) return;
  if (guesses[0].v !== 'show') tieBlock();
  let at = state.at && place(state.at), col = state.reach?.at, pos = moved(state, []), kept = 0;
  for (const g of guesses) {
    let ok;
    if (g.v === 'show') ok = at = at && type(at, g.key);
    else if (g.v === 'move') { const from = pos; ok = (pos = pos && step(g.key, pos, state.lines)) && moveTo(from, pos); }
    else ok = (col = reached(state.reach, col, g)) !== null && moveCursor(col);
    if (!ok) break;
    kept++;
  }
  if (kept < guesses.length) { blind = Math.max(blind, guesses.at(-1).seq); guesses.length = kept; }
  if (at && kept && guesses.at(-1).v === 'show') { caretMoved = true; setCaret({ ...at, color: serverCaret?.color ?? 'currentColor' }); }
}

function unguess() {
  for (const f of undo.reverse()) f();
  undo = [];
  if (caretMoved) { caretMoved = false; setCaret(serverCaret); }
}

const place = at => {
  const n = nodes.get(at.id);
  if (!n) return null;
  if ('i' in at) return { el: n, i: at.i };
  if ('v' in at) return { box: n, off: at.v };
  return n.nodeType === 3 && at.off <= n.data.length ? { node: n, off: at.off } : null;
};

function type({ node, off, el, i, box }, key) {
  if (box) {
    const before = box.value, cut = key === 'BS' ? 1 : 0;
    if (cut > off) return null;
    box.value = before.slice(0, off - cut) + (cut ? '' : key) + before.slice(off);
    undo.push(() => { box.value = before; });
    return { box, off: cut ? off - 1 : off + 1 };
  }
  // The line may wrap or unwrap by this: free to take its own height until Obsidian says.
  const row = (el ?? node.parentElement).closest('.cm-content > *'), h = row?.style.height;
  if (h) { row.style.height = ''; undo.push(() => { row.style.height = h; }); }
  if (key === 'Enter') return split(node, off, el);
  if (el) {  // an empty line
    if (key === 'BS') return null;
    const t = doc.createTextNode(key);
    el.insertBefore(t, el.childNodes[i] ?? null);
    undo.push(() => t.remove());
    return { node: t, off: 1 };
  }
  if (key === 'BS' && off === 0) return null;
  const before = node.data;
  node.data = key === 'BS' ? before.slice(0, off - 1) + before.slice(off) : before.slice(0, off) + key + before.slice(off);
  undo.push(() => { node.data = before; });
  return { node, off: key === 'BS' ? off - 1 : off + 1 };
}

// Where vim's cursor is after the guessed motions in `list`, from where `s` has it.
function moved(s, list) {
  const L = s.lines;
  let p = L && { row: L.at, col: L.col, want: L.want ?? Infinity };
  for (const g of list) if (g.v === 'move') p = p && step(g.key, p, L);
  return p;
}
// One motion further. The agent's `lands` are for the column the cursor aimed for when it measured them.
const step = (key, p, L) => motion(key, p, L.rows, p.want === (L.want ?? Infinity) ? L.lands : {});
const lineOf = (L, row) => L.rows[row] ?? L.lands[row];

// The same in the stretch of the line the agent measured (`reach`), for a line that is not in `lines`.
const reached = (reach, at, g) => g.v === 'word' ? within(reach, at, g.key) : at + (g.v === 'right') - (g.v === 'left');

// Vim's block cursor from `from` to `to` among the lines the agent reported: moved by as much as
// the two characters are apart in this copy, and in the second one's font.
function moveTo(from, to) {
  const el = nodes.get(state.lines.cur), t = el?.firstChild, a = charAt(from), b = charAt(to);
  // On a tab (a nested list's indent) Obsidian draws the cursor somewhere along it.
  if (!a || !b || t?.nodeType !== 3 || a.char === '\t' || b.char === '\t') return false;
  const style = el.style.cssText, data = t.data, height = `${parseFloat(el.style.height) + b.box.height - a.box.height}px`;
  Object.assign(el.style, { left: `${parseFloat(el.style.left) + b.box.left - a.box.left}px`, top: `${parseFloat(el.style.top) + b.box.top - a.box.top}px` });
  if (a.font.join() !== b.font.join()) [el.style.height, el.style.lineHeight, el.style.fontFamily, el.style.fontSize, el.style.fontWeight] = [height, height, ...b.font];
  t.data = !b.char || b.char === ' ' ? '\u00a0' : b.char;
  undo.push(() => { el.style.cssText = style; t.data = data; });
  return true;
}

// Character `col` of line `row` in this copy: itself, its box and its font. An empty line has none,
// so one is put in for as long as it takes to measure it.
function charAt({ row, col }) {
  const r = lineOf(state.lines, row), n = nodes.get(r?.id);
  if (!n?.isConnected) return null;
  let text = n, probe = null;
  if (n.nodeType === 3) col = r.off;
  else {
    if (!r.text) probe = n.insertBefore(doc.createTextNode('x'), n.firstChild);
    const texts = doc.createTreeWalker(n, NodeFilter.SHOW_TEXT);
    text = n.textContent === (r.text || 'x') ? texts.nextNode() : null;
    while (text && col >= text.length) { col -= text.length; text = texts.nextNode(); }
  }
  if (!text || col >= text.length) { probe?.remove(); return null; }
  const at = doc.createRange(), s = win.getComputedStyle(text.parentElement);
  at.setStart(text, col);
  at.setEnd(text, col + 1);
  const out = { char: probe ? '' : text.data[col], box: at.getBoundingClientRect(), font: [s.fontFamily, s.fontSize, s.fontWeight] };
  probe?.remove();
  return out;
}

// Enter on a plain line (the agent's `enter`): the line ends at the cursor and the rest, less the
// blanks it starts with, goes on a new line below, with the caret at its start. Not when the text
// typed on the line has made it a list, quote, heading or the like since.
function split(node, off, el) {
  const line = el ?? node.parentElement;
  if (!line?.classList.contains('cm-line') || (node && line.firstChild !== node)) return null;
  if (/^(\s|[-*+] |\d+[.)]\s|>|#|```|\|)/.test(line.textContent)) return null;
  const next = doc.createElement('div');
  next.className = 'cm-line';
  const rest = node ? node.data.slice(off).replace(/^\s+/, '') : '';
  if (node) {
    const before = node.data;
    node.data = before.slice(0, off);
    const br = node.data ? null : line.appendChild(doc.createElement('br'));
    undo.push(() => { node.data = before; br?.remove(); });
  }
  line.after(next);
  undo.push(() => next.remove());
  if (rest) {
    next.append(rest);
    return { node: next.firstChild, off: 0 };
  }
  next.append(doc.createElement('br'));
  return { el: next, i: 0 };
}

// Vim's block cursor is drawn at Obsidian's coordinates. Where this browser wraps the line elsewhere its
// letter is not there: shifted onto it, as far from the letter's box as it is in Obsidian.
function tieBlock() {
  const b = cur.block, el = b && nodes.get(b.cur), n = b && nodes.get(b.at.id);
  if (!el?.isConnected || !n?.isConnected) return;
  let t = n;
  if (n.nodeType === 3) {
    if (!n.length) return;
    const from = Math.min(b.at.off, n.length - 1);
    t = doc.createRange();
    t.setStart(n, from);
    t.setEnd(n, from + 1);
  }
  el.style.translate = '';
  const c = el.getBoundingClientRect(), l = t.getBoundingClientRect();
  el.style.translate = `${l.left + b.dx - c.left}px ${l.top + b.dy - c.top}px`;
}

// Vim's block cursor onto character `col` of the reach the agent measured.
function moveCursor(col) {
  const r = state.reach, el = r && nodes.get(r.cur), t = el?.firstChild;
  if (!el || t?.nodeType !== 3 || col < r.lo || col > r.hi) return false;
  const [left, data] = [el.style.left, t.data];
  el.style.left = `${r.xs[col]}px`;
  t.data = r.chars[col] === ' ' ? '\u00a0' : r.chars[col];
  undo.push(() => { el.style.left = left; t.data = data; });
  return true;
}

// The text caret and the selection, Obsidian's (from the agent's caret()) or after the last typed
// guess, placed by this copy's own text. Done just before the frame is drawn: measuring at once
// would lay the whole page out for every message, which a slower machine cannot keep up with.
let caretWant = null, caretFrame = false, selEls = [], lastGuessed = null;
function setCaret(c) {
  caretWant = c;
  if (!caretFrame) { caretFrame = true; requestAnimationFrame(placeCaret); }
}
function placeCaret() {
  caretFrame = false;
  if (!guesses.length) tieBlock();
  const c = caretWant;
  let used = 0;
  if (c?.sel) { drawCaret(null); used = drawSelection(c); }
  for (const e of selEls.slice(used)) e.style.display = 'none';
  if (c?.sel) return;
  const drawn = c?.node || c?.el || c?.box, p = drawn ? c : c?.at && place(c.at);
  const b = p && (p.node ?? p.el ?? p.box).isConnected && locate(p);
  drawCaret(b ? { ...b, color: c.color } : c?.x !== undefined ? c : null);
  // Once Obsidian has caught up, how far its caret is from where the last guess drew one.
  if (drawn) lastGuessed = b;
  else if (b && lastGuessed && !guesses.length && tally.caretOff.length < 20) {
    tally.caretOff.push([b.x - lastGuessed.x, b.y - lastGuessed.y].map(Math.round).join(','));
    lastGuessed = null;
  }
}

// Where a caret at text position `p` is drawn in this copy.
function locate(p) {
  if (p.box) {  // a text box says nothing of where its letters are: measured, in this frame's fonts
    const s = win.getComputedStyle(p.box), e = p.box.getBoundingClientRect(), g = doc.createElement('canvas').getContext('2d');
    g.font = s.font;
    const h = parseFloat(s.fontSize) * 1.2, x = e.left + parseFloat(s.borderLeftWidth) + parseFloat(s.paddingLeft) - p.box.scrollLeft;
    return { x: Math.min(x + g.measureText(p.box.value.slice(0, p.off)).width, e.right), y: e.top + (e.height - h) / 2, h };
  }
  const r = doc.createRange();
  if (p.node) {
    if (!p.node.data.length) return null;
    r.setStart(p.node, Math.max(p.off - 1, 0));
    r.setEnd(p.node, Math.max(p.off, 1));
    const b = r.getBoundingClientRect();
    return { x: p.off ? b.right : b.left, y: b.top, h: b.height };
  }
  r.setStart(p.el, p.i);
  const b = r.getClientRects()[0];
  if (b) return { x: b.left, y: b.top, h: b.height };
  // After a widget (a link's icon) it has none: it is where the widget ends.
  const w = p.el.childNodes[p.i - 1]?.getClientRects?.()[0];
  if (w) return { x: w.right, y: w.top, h: w.height };
  // On an empty line it is where the line break is.
  const br = p.el.childNodes[p.i]?.getClientRects?.()[0];
  if (br?.height) return { x: br.left, y: br.top, h: br.height };
  // An empty line has no box for the caret; use the line's.
  const e = p.el.getBoundingClientRect();
  return { x: e.left + parseFloat(win.getComputedStyle(p.el).paddingLeft), y: e.top, h: e.height };
}

// The selection's highlight over each piece of text in it.
// Returns how many of the highlight elements it used.
function drawSelection({ sel, color }) {
  const [a, z] = sel.map(place);
  if (!a || !z) return 0;
  const r = doc.createRange();
  try {
    r.setStart(a.node ?? a.el, a.node ? a.off : a.i);
    r.setEnd(z.node ?? z.el, z.node ? z.off : z.i);
  } catch { return 0; }
  let used = 0;
  const texts = doc.createTreeWalker(r.commonAncestorContainer, NodeFilter.SHOW_TEXT);
  for (let t = texts.currentNode.nodeType === 3 ? texts.currentNode : texts.nextNode(); t; t = texts.nextNode()) {
    if (!r.intersectsNode(t)) continue;
    const part = doc.createRange();
    part.selectNodeContents(t);
    if (t === r.startContainer) part.setStart(t, r.startOffset);
    if (t === r.endContainer) part.setEnd(t, r.endOffset);
    for (const b of part.getClientRects()) {
      const d = selEls[used] = overlay(selEls[used], 'mirror-sel');
      d.style.cssText = `left:${b.left}px;top:${b.top}px;width:${b.width}px;height:${b.height}px;background:${color}`;
      used++;
    }
  }
  return used;
}
