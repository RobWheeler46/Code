// The test fixed in docs/pick-test-rules.md. Run it on a downloaded backup: node scripts/pick-test.js <backup.db>
// Read only for results: nothing in the app uses them.
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import * as E from '../src/engine.js';
import * as L from '../src/longrun.js';
import { mean, sd } from '../src/signalcheck.js';

export const STEP = 21, FROM = 252, TOP = 0.2, RECENT = 4 * 12; // RECENT: the last 4 years in 21 session periods
export const MARKS = { excess: 2, t: 2.4, recentExcess: 1, extraFall: 5 };

export const PICKERS = {
  'Current score': (D, d, r) => r.score,
  'Momentum': (D, d, r) => D.insts[r.i].bars[d - 21].c / D.insts[r.i].bars[d - 252].c - 1,
  'Profitability': (D, d, r) => D.insts[r.i].fund.findLast(q => q.at <= d)?.roic ?? null,
};

// One period of one portfolio: equal amounts in `picks`, bought at the open after d, valued at the open after e. prev: symbol -> weight already held.
function period(D, d, e, picks, prev) {
  const w = 1 / picks.length, now = new Map(); let gross = 0, cost = 0;
  for (const r of picks) {
    const x = D.insts[r.i], buy = x.bars[d + 1].o;
    let div = 0; for (let k = d + 2; k <= e + 1; k++) div += x.divs?.[D.dates[k]] ?? 0;
    const g = (x.bars[e + 1].o + div * (1 - E.DIV_WHT)) / buy * (D.fx[e + 1] / D.fx[d + 1]);
    gross += w * (g - 1); now.set(r.symbol, w * g);
  }
  const rt = E.roundTrip(D, D.insts[picks[0].i]); // every United States share has the same assumed spread
  for (const s of new Set([...now.keys(), ...prev.keys()])) cost += Math.abs((now.has(s) ? w : 0) - (prev.get(s) ?? 0)) * rt / 2;
  for (const [s, v] of now) now.set(s, v / (1 + gross)); // weights drift with prices until the next change
  return { ret: gross - cost, held: now };
}

const perYear = rs => (Math.pow(rs.reduce((a, r) => a * (1 + r), 1), 12 / rs.length) - 1) * 100; // 12 periods of 21 sessions = one year
const worstFall = rs => { let v = 1, hi = 1, dd = 0; for (const r of rs) { v *= 1 + r; hi = Math.max(hi, v); dd = Math.max(dd, 1 - v / hi); } return dd * 100; };

export function judge(picks, bench) {
  const diff = picks.map((r, i) => r - bench[i]), se = sd(diff) / Math.sqrt(diff.length);
  const m = { periods: diff.length, excess: perYear(picks) - perYear(bench), t: se ? mean(diff) / se : 0, recentExcess: perYear(picks.slice(-RECENT)) - perYear(bench.slice(-RECENT)), extraFall: worstFall(picks) - worstFall(bench) };
  m.pass = m.periods > RECENT && m.excess >= MARKS.excess && m.t >= MARKS.t && m.recentExcess >= MARKS.recentExcess && m.extraFall <= MARKS.extraFall;
  return m;
}

export function pickTest(D, pickers = PICKERS) {
  const names = Object.keys(pickers), rets = Object.fromEntries([...names, 'bench'].map(n => [n, []])), held = Object.fromEntries([...names, 'bench'].map(n => [n, new Map()]));
  for (let d = FROM; d + STEP + 1 < D.total; d += STEP) {
    const rows = E.scoreDay({ data: D, model: null }, d).rows.filter(r => r.eligible && r.market === 'US');
    const sets = { bench: rows };
    for (const n of names) {
      const v = rows.map(r => [r, pickers[n](D, d, r)]).filter(q => q[1] != null).sort((a, b) => b[1] - a[1]);
      sets[n] = v.slice(0, Math.max(1, Math.round(v.length * TOP))).map(q => q[0]);
    }
    if (Object.values(sets).some(s => !s.length)) continue; // a period counts only when every portfolio can be formed, so all are compared over the same dates
    for (const [n, picks] of Object.entries(sets)) { const p = period(D, d, d + STEP, picks, held[n]); rets[n].push(p.ret); held[n] = p.held; }
  }
  return { periods: rets.bench.length, from: D.dates[FROM], to: D.dates.at(-1), benchPerYear: perYear(rets.bench), results: Object.fromEntries(names.map(n => [n, judge(rets[n], rets.bench)])) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const file = process.argv[2];
  if (!file) { console.log('Use: node scripts/pick-test.js <downloaded backup file>'); process.exit(1); }
  const { D, included } = L.buildLong(new DatabaseSync(file));
  if (!D) { console.log(`Not enough long history in that file: ${included} shares. Run the long history on the server first.`); process.exit(1); }
  const r = pickTest(D), f = x => (x >= 0 ? '+' : '') + x.toFixed(1);
  console.log(`${r.periods} periods, ${r.from} to ${r.to}. Holding everything: ${f(r.benchPerYear)}% a year.`);
  for (const [n, m] of Object.entries(r.results)) console.log(`${n.padEnd(14)} ${m.pass ? 'PASS' : 'FAIL'}  against holding ${f(m.excess)}% a year (last 4 years ${f(m.recentExcess)}%), t ${m.t.toFixed(2)}, extra worst fall ${f(m.extraFall)} points`);
}
