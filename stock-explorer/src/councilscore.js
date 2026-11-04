// Forward scoring of the council: the opinions sealed on each past date, matched to what the shares did next. Unlike the replay in
// council.js this uses only opinions written at the time, so it cannot have been tuned on the outcomes. Read only.
import { dayIC, mean, sd } from './signalcheck.js';
import { MODEL_KEYS, COUNCIL as C } from './council.js';

const status = (ic, t) => ic > 0 && t >= 2 ? 'supports' : ic > 0 && t >= 1 ? 'weak' : 'none';

export function forward(db, D, H = C.horizon) {
  let log = []; try { log = db.prepare('select date, symbol, json from council_log order by date').all(); } catch { /* nothing sealed yet */ }
  const byDate = new Map(); for (const r of log) (byDate.get(r.date) ?? byDate.set(r.date, []).get(r.date)).push({ symbol: r.symbol, ...JSON.parse(r.json) });
  const idx = Object.fromEntries(D.insts.map((x, i) => [x.t, i])), ics = Object.fromEntries(MODEL_KEYS.map(k => [k, []]));
  let matured = 0, pending = 0; const buys = [], all = [];
  for (const [date, rows] of byDate) {
    const i = D.dates.indexOf(date);
    if (i < 0 || i + H >= D.total) { pending++; continue; } // the result is not in yet: from the next open to H sessions on
    const out = rows.filter(r => idx[r.symbol] != null).map(r => { const b = D.insts[idx[r.symbol]].bars; return { r, y: b[i + H].c / b[i + 1].o - 1 }; });
    matured++;
    for (const k of MODEL_KEYS) {
      const v = out.map(o => ({ s: o.r.opinions.find(p => p.model === k)?.score, y: o.y })).filter(o => o.s != null), ic = v.length >= 5 ? dayIC(v.map(o => o.s), v.map(o => o.y)) : null;
      if (ic != null) ics[k].push(ic);
    }
    for (const o of out) { all.push(o.y); if (o.r.final.action.startsWith('RESEARCH_BUY')) buys.push(o.y); }
  }
  const models = MODEL_KEYS.map(k => {
    const n = ics[k].length; if (n < C.minDays) return { key: k, n, enough: false, ic: n ? mean(ics[k]) : null, t: null, status: 'not_enough_data' };
    const ic = mean(ics[k]), se = sd(ics[k]) / Math.sqrt(Math.max(1, n / H)), t = se ? ic / se : 0;
    return { key: k, n, enough: true, ic, t, status: status(ic, t) };
  });
  const first = [...byDate.keys()][0] ?? null;
  return { horizon: H, sealedDays: byDate.size, matured, pending, firstSealed: first, needDays: C.minDays, models,
    buys: { n: buys.length, mean: buys.length ? mean(buys) : null, allMean: all.length ? mean(all) : null },
    note: first ? `Opinions have been sealed since ${first}. A day's result is known ${H} sessions after it, and ${C.minDays} matured days are needed before any model is judged.` : 'Nothing has been sealed yet. Opinions are saved after each daily price fetch.' };
}
