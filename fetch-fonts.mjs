// Install the fonts the vault asks for, so Obsidian lays text out with them and the relay can send
// browsers the same files. Reads every config folder's appearance settings, enabled snippets and
// theme; for each font a declaration prefers that fontconfig lacks, downloads it if it is a Nerd
// Font (official ryanoasis/nerd-fonts release) and otherwise says to mount it.
// usage: VAULT=/vault FONT_DIR=/data/fonts node fetch-fonts.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const VAULT = process.env.VAULT;
const FONT_DIR = process.env.FONT_DIR;
const read = f => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };

const wanted = new Set();
// Only the first family of each declaration: the rest are fallbacks the author expected to be absent.
const prefer = list => {
  const first = list.split(',')[0]?.trim().replace(/^["']|["']$/g, '');
  if (first && !/^(var\(|inherit|initial|unset|monospace|sans-serif|serif|system-ui|ui-)/.test(first)) wanted.add(first);
};
for (const dir of fs.readdirSync(VAULT).filter(d => d.startsWith('.obsidian'))) {
  const conf = path.join(VAULT, dir);
  let a;
  try { a = JSON.parse(read(path.join(conf, 'appearance.json'))); } catch { continue; }
  for (const k of ['textFontFamily', 'monospaceFontFamily', 'interfaceFontFamily']) if (a[k]) prefer(a[k]);
  const css = [...(a.enabledCssSnippets || []).map(s => read(path.join(conf, 'snippets', `${s}.css`))),
    a.cssTheme ? read(path.join(conf, 'themes', a.cssTheme, 'theme.css')) : ''].join('\n');
  for (const m of css.matchAll(/(?:font-family|--font-[\w-]+)\s*:\s*([^;}]+)/g)) prefer(m[1]);
}

const installed = name => execFileSync('fc-list', [`:family=${name.replace(/([-:,\\=])/g, '\\$1')}`], { encoding: 'utf8' }).trim() !== '';
let added = false;
for (const name of wanted) {
  if (installed(name)) continue;
  const nerd = /^(.+?) ?Nerd Font( Mono| Propo)?$/.exec(name);
  if (!nerd) { console.log(`font "${name}" is not installed: put its files in the fonts folder`); continue; }
  const base = nerd[1].replace(/ /g, ''), prefix = `${base}NerdFont${(nerd[2] || '').trim()}-`;
  const into = path.join(FONT_DIR, base);
  fs.mkdirSync(into, { recursive: true });
  console.log(`downloading font "${name}" from ryanoasis/nerd-fonts`);
  try {
    // Only this family's files: an archive also holds the Mono and Propo variants.
    execFileSync('sh', ['-c', `curl -fsSL "https://github.com/ryanoasis/nerd-fonts/releases/latest/download/${base}.tar.xz" | tar -xJ -C "$1" --wildcards "${prefix}*"`, 'sh', into], { stdio: 'inherit' });
    added = true;
  } catch { console.log(`could not download "${name}": put its files in the fonts folder`); }
}
if (added) execFileSync('fc-cache', ['-f', FONT_DIR]);
