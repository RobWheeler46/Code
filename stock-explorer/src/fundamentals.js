// Point in time company ratios from compact filings facts (see edgar.js). Pure functions: facts + dates + prices in, engine
// entries out. A figure is usable only on dates AFTER the day it was filed, so a result announced tonight cannot touch today.
const DAY = 864e5, days = (a, b) => (Date.parse(b) - Date.parse(a)) / DAY, addDay = d => new Date(Date.parse(d) + DAY).toISOString().slice(0, 10);
const TAX = .21, r4 = x => x == null ? null : Math.round(x * 1e4) / 1e4;

// Single quarters from the running totals companies report (3, 6, 9 and 12 months from the fiscal year start).
// Q1 = 3 months, Q2 = 6 - 3, Q3 = 9 - 6, Q4 = 12 - 9. A quarter is known from the later of the two filings it needs.
export function quarters(series) {
  const by = new Map();
  for (const p of series) {
    const d = days(p.s, p.e), k = d >= 80 && d <= 100 ? 3 : d >= 160 && d <= 200 ? 6 : d >= 245 && d <= 290 ? 9 : d >= 350 && d <= 380 ? 12 : 0; // wide enough for 52 and 53 week years (12, 24, 36, 52 weeks)
    if (k) (by.get(p.s) ?? by.set(p.s, {}).get(p.s))[k] = p;
  }
  const out = [];
  for (const c of by.values()) {
    if (c[3]) out.push({ e: c[3].e, v: c[3].v, f: c[3].f });
    for (const [a, b] of [[3, 6], [6, 9], [9, 12]]) if (c[a] && c[b]) out.push({ e: c[b].e, v: c[b].v - c[a].v, f: c[a].f > c[b].f ? c[a].f : c[b].f });
  }
  const seen = new Map(); // one quarter per end date: keep the earliest known
  for (const q of out) { const p = seen.get(q.e); if (!p || q.f < p.f) seen.set(q.e, q); }
  return [...seen.values()].sort((a, b) => a.e.localeCompare(b.e));
}

// Sum of four consecutive quarters known before `T`, skipping the `back` most recent ones (back 4 = a year earlier). Null if the run has a hole.
export function ttm(qs, T, back = 0) {
  const known = qs.filter(q => q.f < T), hi = known.length - back;
  if (hi < 4) return null;
  const w = known.slice(hi - 4, hi);
  for (let i = 1; i < 4; i++) { const g = days(w[i - 1].e, w[i].e); if (g < 75 || g > 120) return null; } // a 16 week fourth quarter is 112 days
  return w.reduce((a, q) => a + q.v, 0);
}
const latest = (list, T) => list.filter(p => p.f < T).at(-1)?.v ?? null; // list is sorted by end date

// One snapshot of everything known before T.
function snapshot(F, Q, T) {
  const sh = F.flows.shares.filter(p => p.f < T).sort((a, b) => a.e.localeCompare(b.e)).at(-1)?.v ?? null;
  return { rev: ttm(Q.rev, T), revPrev: ttm(Q.rev, T, 4), ni: ttm(Q.ni, T), niPrev: ttm(Q.ni, T, 4), opinc: ttm(Q.opinc, T), eps: ttm(Q.eps, T), ocf: ttm(Q.ocf, T), capex: ttm(Q.capex, T),
    equity: latest(F.inst.equity, T), debt: latest(F.inst.debt, T), shares: sh };
}

// Engine entries {at, rg, eg, roic, lev, pe, fcf} for every trading day with something known. Units only need to be consistent
// because the engine ranks shares against each other. pe and fcf use that day's close.
export function buildFund(F, dates, closes) {
  const Q = Object.fromEntries(['rev', 'ni', 'opinc', 'eps', 'ocf', 'capex'].map(k => [k, quarters(F.flows[k])]));
  const filed = [...new Set([...Object.values(Q).flat(), ...F.flows.shares, ...F.inst.equity, ...F.inst.debt].map(p => p.f))].sort();
  const snaps = filed.map(f => ({ from: addDay(f), s: snapshot(F, Q, addDay(f)) })), out = [];
  let k = -1;
  for (let d = 0; d < dates.length; d++) {
    while (k + 1 < snaps.length && snaps[k + 1].from <= dates[d]) k++;
    if (k < 0) continue;
    const s = snaps[k].s, px = closes[d], capital = (s.equity ?? 0) + (s.debt ?? 0);
    const e = {
      at: d,
      rg: s.rev != null && s.revPrev > 0 ? (s.rev / s.revPrev - 1) * 100 : null,
      eg: s.ni > 0 && s.niPrev > 0 ? (s.ni / s.niPrev - 1) * 100 : null,
      roic: s.opinc != null && capital > 0 ? s.opinc * (1 - TAX) / capital * 100 : null,
      lev: s.debt != null && s.equity > 0 ? s.debt / s.equity : null,
      pe: s.eps > 0 && px > 0 ? px / s.eps : null,
      fcf: s.ocf != null && s.shares > 0 && px > 0 ? (s.ocf - (s.capex ?? 0)) / (s.shares * px) * 100 : null,
    };
    if (Object.entries(e).some(([key, v]) => key !== 'at' && v != null)) out.push(Object.fromEntries(Object.entries(e).map(([key, v]) => [key, key === 'at' ? v : r4(v)])));
  }
  return out;
}
