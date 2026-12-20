// The vim gate rules against tether's cases: node test/gate.mjs
// test/vim-gate-cases.tsv is a copy of tether's; with tether checked out next to this repo (or at
// TETHER), the copy must match it, so that a rule changed there fails here until it is taken over.
import fs from 'node:fs';
import path from 'node:path';
import { gateOf, verdict } from '../public/gate.js';

const here = path.dirname(new URL(import.meta.url).pathname);
const copy = fs.readFileSync(path.join(here, 'vim-gate-cases.tsv'), 'utf8');
const theirs = path.join(process.env.TETHER || path.join(here, '../../tether'), 'vim-gate-cases.tsv');
let failed = 0;
if (fs.existsSync(theirs) && fs.readFileSync(theirs, 'utf8') !== copy) {
  console.log(`FAIL test/vim-gate-cases.tsv differs from ${theirs}`);
  failed++;
}
for (const line of copy.split('\n').filter(l => l && !l.startsWith('#'))) {
  const [name, mode, pending, popup, reach, mapped, gate, key, expect] = line.split('\t');
  const [lo, at, hi] = reach === '-' ? [] : reach.split(':').map(Number);
  const state = { mode, pending: pending === '1', popup: popup === '1', reach: reach === '-' ? null : { lo, at, hi }, mapped: mapped === '-' ? '' : mapped };
  const got = [gateOf(state), verdict(gateOf(state), key, state)];
  if (got[0] !== gate || got[1] !== expect) {
    console.log(`FAIL ${name}: got ${got.join(' ')}, want ${gate} ${expect}`);
    failed++;
  }
}
console.log(failed ? `${failed} failed` : 'all cases pass');
process.exit(failed ? 1 : 0);
