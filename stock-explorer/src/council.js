// Research only council. The engine's separate models each give a sealed opinion on every share; each model's weight comes only from how
// well it predicted on matured past days; a stress gate can veto. The result is a research direction, never an order: nothing here imports
// a broker, and the paper run and the practice account do not read it. Thresholds are fixed here, before looking at any result.
import * as E from './engine.js';
import { scoreHistory, dayIC, mean, sd } from './signalcheck.js';
import { eventGate } from './events.js';

export const COUNCIL = { horizon: 10, minDays: 20, shrinkK: 12, cap: .3, buyAt: 70, avoidAt: 30, stressDrawdown: .10, stressLookback: 120 };
export const MODEL_KEYS = ['momentum_trend', 'technical_breakout', 'quality_growth', 'value_reversion']; // the learned forecast joins only once it passes its own check
const NEEDS_ACCOUNTS = new Set(['quality_growth', 'value_reversion']);

// How well did one model rank shares on past days whose outcome is already known? Shares it could not score that day are left out of that day.
export function modelEvidence(days, key, C = COUNCIL) {
  const ics = [];
  for (const x of days) {
    const rs = x.rows.filter(r => r.models[key] != null && r.f[C.horizon] != null);
    const ic = rs.length >= 5 ? dayIC(rs.map(r => r.models[key]), rs.map(r => r.f[C.horizon])) : null;
    if (ic != null) ics.push(ic);
  }
  const n = ics.length;
  if (n < C.minDays) return { key, n, enough: false, ic: null, t: null, shrunk: 0, status: 'not_enough_data' };
  const ic = mean(ics), indep = Math.max(1, n / C.horizon), se = sd(ics) / Math.sqrt(indep), t = se ? ic / se : 0;
  const shrunk = ic * indep / (indep + C.shrinkK); // few independent stretches pull the estimate toward zero
  const status = ic > 0 && t >= 2 ? 'supports' : ic > 0 && t >= 1 ? 'weak' : 'none';
  return { key, n, enough: true, ic, t, shrunk, status };
}

// Weights only for models with some evidence, capped. Too few evidenced models to respect the cap means no weights at all.
export function weights(evidence, C = COUNCIL) {
  const live = evidence.filter(e => (e.status === 'supports' || e.status === 'weak') && e.shrunk > 0);
  if (!live.length) return { w: {}, reason: 'NO_MODEL_WITH_EVIDENCE' };
  if (live.length * C.cap < 1 - 1e-9) return { w: {}, reason: 'CAP_INFEASIBLE' };
  let w = Object.fromEntries(live.map(e => [e.key, e.shrunk])), free = new Set(live.map(e => e.key)), fixed = 0;
  for (let k = 0; k < live.length; k++) { // clip anyone over the cap, share the rest among the others
    const tot = [...free].reduce((a, m) => a + w[m], 0), left = 1 - fixed; let over = false;
    for (const m of [...free]) { w[m] = w[m] / tot * left; if (w[m] > C.cap + 1e-12) { w[m] = C.cap; free.delete(m); fixed += C.cap; over = true; } }
    if (!over) break;
  }
  return { w, reason: null };
}

// The market stress gate: the equal weighted market index well below its recent high.
export function stress(D, d = D.total - 1, C = COUNCIL) {
  const win = D.index.slice(Math.max(0, d - C.stressLookback + 1), d + 1), dd = 1 - D.index[d] / Math.max(...win);
  return { id: 'stress', name: 'Market stress', checked: true, vetoed: dd >= C.stressDrawdown, detail: `Market index ${(dd * 100).toFixed(1)}% below its ${C.stressLookback} session high; the gate closes at ${(C.stressDrawdown * 100)}%.` };
}
export const EVENT_GATE = { id: 'events', name: 'Earnings and news events', checked: false, vetoed: false, detail: 'No earnings dates are stored yet, so this gate cannot check anything. A proposal stays unverified until it can.' };

export function opinion(key, row, C = COUNCIL) {
  const score = row.models[key];
  if (score == null) return { model: key, action: 'ABSTAIN', score: null, reason: NEEDS_ACCOUNTS.has(key) ? 'NO_COMPANY_ACCOUNTS' : 'NOT_ENOUGH_SIGNALS' };
  return { model: key, action: score >= C.buyAt ? 'BUY' : score <= C.avoidAt ? 'AVOID' : 'NEUTRAL', score: Math.round(score), reason: null };
}

// One recommendation per share: a lean from the weighted models, the gates, and the strongest opposing opinion.
export function decide(ops, w, noWeightReason, gates, C = COUNCIL) {
  const used = ops.filter(o => w[o.model] != null && o.score != null), tw = used.reduce((a, o) => a + w[o.model], 0);
  const lean = tw ? used.reduce((a, o) => a + o.score * w[o.model], 0) / tw : null;
  const veto = gates.find(g => g.vetoed);
  let action = 'DO_NOT_TRADE', reason;
  if (noWeightReason) reason = noWeightReason;
  else if (lean == null) reason = 'ALL_WEIGHTED_MODELS_ABSTAINED';
  else if (lean < C.buyAt) reason = 'LEAN_BELOW_BUY_LINE';
  else if (veto) reason = 'VETO_' + veto.id.toUpperCase();
  else if (!gates.every(g => g.checked)) { action = 'RESEARCH_BUY_UNVERIFIED'; reason = 'GATE_NOT_CHECKABLE'; } // would be blocked: a gate could not look
  else action = 'RESEARCH_BUY';
  const against = lean != null && lean >= C.buyAt ? ops.filter(o => o.action === 'AVOID').sort((a, b) => a.score - b.score)[0] : ops.filter(o => o.action === 'BUY').sort((a, b) => b.score - a.score)[0];
  return { action, reason, lean: lean == null ? null : Math.round(lean), dissent: against ?? null };
}

export function council(D, days = scoreHistory(D), C = COUNCIL, events = new Map(), issues = new Map(), accounts = new Map()) { // events: symbol -> earnings dates already on file; accounts: symbol -> why its accounts are missing or thin
  const s = { data: D, model: null }, d = D.total - 1, sc = E.scoreDay(s, d);
  const evidence = MODEL_KEYS.map(k => modelEvidence(days, k, C)), { w, reason } = weights(evidence, C), st = stress(D, d, C);
  const rows = sc.rows.filter(r => r.eligible).map(r => {
    const opinions = MODEL_KEYS.map(k => opinion(k, r, C)), eg0 = eventGate(events.get(r.symbol), sc.date), eg = !eg0.checked && r.symbol.endsWith('.L') ? { ...eg0, detail: 'No earnings dates source for London shares yet' } : !eg0.checked && issues.has(r.symbol) ? { ...eg0, detail: 'Could not fetch the filings list: ' + issues.get(r.symbol) } : eg0, final = decide(opinions, w, reason, [st, eg], C);
    return { symbol: r.symbol, name: r.name, opinions, final, events: eg, accounts: accounts.get(r.symbol) ?? null, sealed: E.short({ date: sc.date, symbol: r.symbol, opinions }) };
  }).sort((a, b) => (b.final.lean ?? -1) - (a.final.lean ?? -1));
  const ck = rows.filter(r => r.events.checked), near = ck.filter(r => r.events.vetoed).length;
  const gates = [st, { ...EVENT_GATE, checked: ck.length > 0, vetoed: false, detail: ck.length ? `${ck.length} of ${rows.length} shares have earnings dates on file; ${near} have results expected close, which blocks a buy for those. Shares without dates stay unverified.` : EVENT_GATE.detail }];
  return { asOf: sc.date, researchOnly: true, evidence, weights: w, weightReason: reason, gates, rows, rules: C,
    notes: ['This is a research direction. It cannot place an order and the practice account does not read it.',
      'A model only counts if it ranked shares better than chance on past days whose result was already known. Models without that evidence are shown but carry no weight.',
      'The whole council is tested on one market over a few years, so even a model with evidence needs forward results before anyone relies on it.'] };
}

// Keep today's opinions sealed: the first record for a date and share is never rewritten, so forward results can later be matched to them.
export function seal(db, c) {
  db.exec('create table if not exists council_log(date text not null, symbol text not null, hash text not null, json text not null, primary key(date, symbol))');
  const put = db.prepare('insert or ignore into council_log values(?,?,?,?)'); let n = 0;
  for (const r of c.rows) n += put.run(c.asOf, r.symbol, r.sealed, JSON.stringify({ opinions: r.opinions, final: r.final })).changes;
  return n;
}
