// Do the engine's scores predict anything? Replays today's scoring over stored history with no trading.
// Each day uses only data up to that day's close; outcomes are measured from the NEXT open to the close h sessions later,
// which is when the engine could actually have bought. Pure functions of the data: no network, no broker, no state.
import * as E from './engine.js';

export const HORIZONS = [5, 10, 20], FROM = 150, MAIN = 10; // the same warm-up the engine uses; 10 sessions matches the forecast horizon
export const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
export const sd = a => { const m = mean(a); return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / Math.max(1, a.length - 1)); };
const avgRank = a => { // ties share the average rank; scores are whole numbers so ties are common
  const idx = a.map((_, i) => i).sort((i, j) => a[i] - a[j]), r = new Array(a.length);
  for (let s = 0; s < idx.length;) { let e = s; while (e + 1 < idx.length && a[idx[e + 1]] === a[idx[s]]) e++; for (let k = s; k <= e; k++) r[idx[k]] = (s + e) / 2; s = e + 1; }
  return r;
};
export function dayIC(p, y) { // Spearman rank correlation across shares on one day
  if (p.length < 5) return null;
  const a = avgRank(p), b = avgRank(y), ma = mean(a), mb = mean(b);
  let c = 0, va = 0, vb = 0; for (let i = 0; i < a.length; i++) { c += (a[i] - ma) * (b[i] - mb); va += (a[i] - ma) ** 2; vb += (b[i] - mb) ** 2; }
  return va && vb ? c / Math.sqrt(va * vb) : null;
}

// One entry per decision day: the engine's scores plus what happened next. f[h] = close h sessions on / next open - 1.
export const resetScoreMemo = () => { memo = null; };
let memo = null; // the last scored history of the paper run's data: a new session only needs its newest days scored again (older days are final)
export function scoreHistory(D, { horizons = HORIZONS, from = FROM } = {}) {
  const maxH = Math.max(...horizons), tag = horizons.join() + '|' + from;
  const reuse = !!D.structure && memo && memo.structure === D.structure && memo.tag === tag && memo.total <= D.total && D.dates[memo.total - 1] === memo.lastDate;
  const keepTo = reuse ? Math.max(from, memo.total - maxH - 1) : from; // a day is final once every forward return it needs is known
  const s = { data: D, model: null }, out = reuse ? memo.days.filter(x => x.d < keepTo) : [];
  for (let d = keepTo; d < D.total - 1; d++) {
    const sc = E.scoreDay(s, d), rows = sc.rows.filter(r => r.score != null).map(r => {
      const b = D.insts[r.i].bars, f = {};
      for (const h of horizons) if (d + h < D.total) f[h] = b[d + h].c / b[d + 1].o - 1;
      return { symbol: r.symbol, score: r.score, models: r.models, pct: r.pct, f };
    });
    out.push({ d, date: sc.date, regime: sc.regime, rows });
  }
  if (D.structure) memo = { structure: D.structure, tag, total: D.total, lastDate: D.dates[D.total - 1], days: out };
  return out;
}

// Summary of ranking quality at one horizon.
function atHorizon(days, h, cost) {
  const ok = days.filter(x => x.rows.length >= 5 && x.rows.every(r => r.f[h] != null));
  if (ok.length < 20) return { h, n: ok.length, enough: false };
  const ics = ok.map(x => dayIC(x.rows.map(r => r.score), x.rows.map(r => r.f[h]))).filter(v => v != null);
  const m = mean(ics), se = sd(ics) / Math.sqrt(Math.max(1, ics.length / h)); // overlapping windows: count independent stretches, not days
  const third = x => { const k = Math.max(1, Math.floor(x.rows.length / 3)), s = [...x.rows].sort((a, b) => b.score - a.score); return { top: s.slice(0, k), bot: s.slice(-k) }; };
  const avg = rs => mean(rs.map(r => r.f[h]));
  const per = ok.map(x => { const { top, bot } = third(x); return { top: avg(top), bot: avg(bot), all: avg(x.rows), topWins: top.filter(r => r.f[h] > 0).length, topN: top.length }; });
  const topMean = mean(per.map(p => p.top)), botMean = mean(per.map(p => p.bot)), allMean = mean(per.map(p => p.all));
  const byRegime = Object.fromEntries(['risk_on', 'risk_off'].map(g => { const v = ok.filter(x => x.regime === g).map(x => dayIC(x.rows.map(r => r.score), x.rows.map(r => r.f[h]))).filter(q => q != null); return [g, { n: v.length, ic: v.length ? mean(v) : null }]; }));
  return { h, n: ok.length, enough: true, ic: m, se, t: se ? m / se : 0, topMean, botMean, allMean, spread: topMean - botMean, topAfterCost: topMean - cost, topBeatBottomPct: 100 * per.filter(p => p.top > p.bot).length / per.length,
    topPositivePct: 100 * per.reduce((a, p) => a + p.topWins, 0) / per.reduce((a, p) => a + p.topN, 0), byRegime };
}

// Thresholds are fixed here, before looking at any result: 'supports' needs a positive mean and t >= 2 on the 10 session horizon.
export const verdict = r => !r?.enough ? 'not_enough_data' : r.ic > 0 && r.t >= 2 ? 'supports' : r.ic > 0 && r.t >= 1 ? 'weak' : 'none';

export function signalCheck(D, opts = {}) {
  const days = opts.days ?? scoreHistory(D, opts), cost = E.roundTrip(D, D.insts[0]); // days: already scored, so a caller that needs them too does not score twice
  const horizons = Object.fromEntries(HORIZONS.map(h => [h, atHorizon(days, h, cost)]));
  const main = horizons[MAIN], ok = days.filter(x => x.rows.length >= 5 && x.rows.every(r => r.f[MAIN] != null));
  const icBy = get => { // shares with no value for this part that day are left out of that day's ranking
    const v = ok.map(x => { const rs = x.rows.filter(r => get(r) != null); return dayIC(rs.map(get), rs.map(r => r.f[MAIN])); }).filter(q => q != null);
    return v.length >= 20 ? mean(v) : null;
  };
  const withAccounts = D.insts.filter(x => x.fund?.length).length;
  const month = {}; for (const x of ok) { const ic = dayIC(x.rows.map(r => r.score), x.rows.map(r => r.f[MAIN])); if (ic != null) (month[x.date.slice(0, 7)] ??= []).push(ic); }
  return { asOf: D.dates?.[D.total - 1] ?? null, sessions: D.total, decisionDays: days.length, from: days[0]?.date, to: days.at(-1)?.date, costPct: cost * 100, mainHorizon: MAIN, verdict: verdict(main), horizons,
    monthly: Object.entries(month).map(([m, v]) => ({ month: m, n: v.length, ic: mean(v) })),
    models: Object.fromEntries(['momentum_trend', 'technical_breakout', 'quality_growth', 'value_reversion'].map(k => [k, icBy(r => r.models[k])])),
    signals: Object.entries(E.SIGNALS).map(([key, [group, label]]) => ({ key, group, label, ic: icBy(r => r.pct[key]) })).filter(x => x.ic != null).sort((a, b) => b.ic - a.ic),
    caveats: [`The ${D.insts.length} shares were chosen today from famous, long listed large companies, so past returns look better than a fair sample would. Rank correlation inside the group is less affected, but this is still one market.`,
      withAccounts ? `Company accounts data was used for ${withAccounts} of ${D.insts.length} shares, and only from the day after each filing. Banks and insurers report revenue differently, so a few shares have gaps.`
        : 'Only price, volume and chart signals were scored. Company accounts data was not available for this check.',
      `Overlapping windows are counted as independent stretches, and the result is one run over about ${Math.max(1, Math.round(D.total / 252))} years of one market. A good result is encouraging, not proof.`] };
}
