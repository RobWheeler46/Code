// Research only: a long history of the same shares from EODHD, kept in its own table, to ask whether any model ranks shares better than chance over
// more years and more market conditions than the paper run has. Nothing in the paper run, the council or any order reads it, and nothing here is tuned:
// the models, horizons and thresholds are the ones already in use, fixed before any long result was seen.
import * as E from './engine.js';
import * as S from './shadow.js';
import * as Eodhd from './eodhd.js';
import { scoreHistory, signalCheck, dayIC, mean } from './signalcheck.js';
import { pickTest } from './picktest.js';
import { MODEL_KEYS, modelEvidence, COUNCIL } from './council.js';

export const YEARS = 15, BREAK = 0.25; // a close to close move beyond this in the old history is listed as a possible data break
// Known: EODHD's older prices for these are not adjusted for a share consolidation (Aviva) or a rights issue (National Grid), so they carry a false jump.
export const EXCLUDE = { 'AV.L': 'a share consolidation is not adjusted at EODHD', 'NG.L': 'a rights issue is not adjusted at EODHD' };
export const BENCH = 'RSP'; // an equal weight fund of the whole S&P 500, which drops failed companies and adds new ones as they happen: the yardstick for how much today's survivors flatter the history
const SOFT = /^(OHLC|GAP|JUMP)@/; // bad ticks and gaps in old history are tolerated and reported; anything else refuses the share

export function init(db) {
  db.exec(`create table if not exists research_bars(symbol text not null, date text not null, o real, h real, l real, c real, v real, primary key(symbol, date));
    create table if not exists research_dividends(symbol text not null, date text not null, amount real not null, primary key(symbol, date));
    create table if not exists research_issue(symbol text primary key, issue text not null);
    create table if not exists research_result(id integer primary key check(id = 1), at text not null, json text not null);`);
}
export function save(db, result, at = new Date().toISOString()) { init(db); db.prepare('insert or replace into research_result values(1, ?, ?)').run(at, JSON.stringify(result)); }
export function load(db) { init(db); const r = db.prepare('select at, json from research_result').get(); return r ? { at: r.at, ...JSON.parse(r.json) } : null; }

// Fetch the long history, three shares at a time. A share that fails is left out and listed; it never stops the others.
export async function fetchLong(db, { key = process.env.EODHD_API_KEY, fetchImpl, now = Date.now(), years = YEARS, progress = () => {}, universe = S.activeUniverse(db) } = {}) {
  init(db);
  if (!key) return { ok: false, issues: ['NO_EODHD_KEY'] };
  const syms = [...universe.map(u => u[0]).filter(s => !EXCLUDE[s]), S.FX, BENCH], put = db.prepare('insert into research_bars values(?,?,?,?,?,?,?)');
  const bad = db.prepare('insert or replace into research_issue values(?,?)'), good = db.prepare('delete from research_issue where symbol=?');
  let next = 0, done = 0; const failed = [];
  progress(0, syms.length); // so the screen can say how many there will be before the first one finishes
  await Promise.all([0, 1, 2].map(async () => {
    while (next < syms.length) {
      const sym = syms[next++], fx = sym === S.FX;
      const r = await Eodhd.fetchPrimary(fx ? 'GBPUSD' : sym, { fx, key, fetchImpl, now, years, rules: { minBars: 250, maxJump: 1e9, maxGapDays: 30, maxStaleDays: 10 } });
      const hard = r.bars.length ? r.issues.filter(i => !SOFT.test(i)) : r.issues;
      if (hard.length) { failed.push(`${sym}: ${hard[0]}`); bad.run(sym, hard[0]); }
      else {
        const dv = fx || sym === BENCH || S.isUK(sym) ? null : await Eodhd.fetchDividends(Eodhd.parts(sym)[0], { key, fetchImpl, from: new Date(now - (years + 1) * 365 * 864e5).toISOString().slice(0, 10) }); // US shares only; a failed list just means no dividends for that share
        db.exec('begin');
        try { db.prepare('delete from research_bars where symbol=?').run(sym); for (const b of r.bars) put.run(sym, b.date, b.o, b.h, b.l, b.c, b.v); good.run(sym); if (dv?.ok) { db.prepare('delete from research_dividends where symbol=?').run(sym); for (const x of dv.divs) db.prepare('insert or replace into research_dividends values(?,?,?)').run(sym, x.date, x.amount); } db.exec('commit'); } catch (e) { db.exec('rollback'); throw e; }
      }
      progress(++done, syms.length);
    }
  }));
  return { ok: true, fetched: syms.length - failed.length, failed: failed.sort() };
}

// Engine data for the shares whose history reaches back far enough, plus who was left out and why.
export function buildLong(db, { years = YEARS, now = Date.now(), universe: all = S.activeUniverse(db) } = {}) {
  init(db);
  const first = Object.fromEntries(db.prepare('select symbol, min(date) d from research_bars group by symbol').all().map(r => [r.symbol, r.d]));
  let target = new Date(now - years * 365 * 864e5 + 45 * 864e5).toISOString().slice(0, 10); // about six weeks of slack
  const universe = all.filter(u => !EXCLUDE[u[0]]);
  let ok = universe.filter(u => first[u[0]] && first[u[0]] <= target), shortened = false;
  if (ok.length < 20) { // the plan may give fewer years than asked: use the longest window that most shares reach, and say so in the report
    const starts = universe.map(u => first[u[0]]).filter(Boolean).sort();
    if (starts.length >= 20) { target = starts[Math.floor(starts.length * 0.8) - 1]; ok = universe.filter(u => first[u[0]] && first[u[0]] <= target); shortened = true; }
  }
  const late = universe.filter(u => !ok.includes(u));
  const excluded = [...Object.entries(EXCLUDE).map(([symbol, why]) => ({ symbol, why })), ...late.map(u => ({ symbol: u[0], why: first[u[0]] ? `history starts ${first[u[0]]}, after the window` : 'no history fetched' }))];
  const D = ok.length >= 20 && first[S.FX] ? S.buildData(db, { table: 'research_bars', universe: ok, minHistory: 1000 }) : null;
  return { D, excluded, included: ok.length, shortened };
}

const yearOf = date => date.slice(0, 4);

// Pure. How much faster did the shares in this check grow than a fund that holds the whole index equally and so carries the failures too? bars: [{date, c}] of that fund in dollars.
export function survivorship(D, bars) {
  if (!bars?.length || !D?.fx?.length) return null;
  const by = new Map(bars.map(b => [b.date, b.c])); let last = null;
  const px = D.dates.map((d, i) => { if (by.has(d)) last = by.get(d); return last == null ? null : last * D.fx[i]; });
  if (px[0] == null) return null; // the fund started after the history did: nothing fair to compare
  const years = D.total / 252, pa = x => (Math.pow(x, 1 / years) - 1) * 100, basketPct = pa(D.index.at(-1) / D.index[0]), benchPct = pa(px.at(-1) / px[0]);
  return { years, basketPct, benchPct, gapPct: basketPct - benchPct };
}

// The whole report from engine data: the existing signal check, each model's evidence, a year by year view, a full paper run over the same years, and possible data breaks.
export function longReport(D, meta = {}) {
  const days = scoreHistory(D), sc = signalCheck(D, { days }), H = COUNCIL.horizon;
  const evidence = MODEL_KEYS.map(k => modelEvidence(days, k));
  const per = {};
  for (const x of days) {
    for (const k of MODEL_KEYS) {
      const rs = x.rows.filter(r => r.models[k] != null && r.f[H] != null); if (rs.length < 5) continue;
      const ic = dayIC(rs.map(r => r.models[k]), rs.map(r => r.f[H])); if (ic != null) (((per[yearOf(x.date)] ??= {})[k]) ??= []).push(ic);
    }
  }
  const byYear = Object.entries(per).sort().map(([year, m]) => ({ year, ...Object.fromEntries(MODEL_KEYS.map(k => [k, m[k]?.length ? mean(m[k]) : null])) }));
  const whole = {}; for (const m of sc.monthly) { const y = yearOf(m.month + '-01'); (whole[y] ??= { n: 0, s: 0 }).n += m.n; whole[y].s += m.ic * m.n; }
  const scoreByYear = Object.entries(whole).sort().map(([year, w]) => ({ year, ic: w.s / w.n }));
  const s = E.createSim(S.PAPER_CFG, D); while (E.stepDay(s)); // the same rules, costs and learned forecast as the paper run, over all the years
  const m = s.model, backtest = { compare: S.compare(s.nav), trades: s.closed.length, costs: s.costs, model: m ? { status: m.status, n: m.n, need: m.need, valIC: m.valIC, minIC: m.minIC } : null };
  const breaks = []; for (const x of D.insts) for (let i = 1; i < D.total; i++) { const mv = x.bars[i].c / x.bars[i - 1].c - 1; if (Math.abs(mv) > BREAK) breaks.push({ symbol: x.t, date: D.dates[i], move: mv }); }
  breaks.sort((a, b) => Math.abs(b.move) - Math.abs(a.move));
  return { ok: true, from: D.dates[0], to: D.dates.at(-1), sessions: D.total, shares: D.insts.length, ...meta, verdict: sc.verdict, decisionDays: sc.decisionDays, horizons: sc.horizons, models: sc.models, evidence, byYear, scoreByYear,
    signals: sc.signals.slice(0, 6), backtest, breakCount: breaks.length, breaks: breaks.slice(0, 20),
    caveats: ['The shares are today\'s large, long listed companies, so every year of this history favours survivors: companies that failed or were removed are missing. Rank correlation inside the group is less affected, but returns are flattered. The survivorship line above puts a rough size on that.',
      'Old prices come from one provider. Corporate actions it does not adjust for (listed under possible data breaks) add noise to the shares involved.',
      'The same models, horizons and thresholds as the live check were used, chosen before this history was fetched. A long history makes a real edge easier to see and does not create one.'] };
}

export function computeLong(db, opts = {}) {
  const { D, excluded, included, shortened } = buildLong(db, opts);
  if (!D) return { ok: false, reason: `Not enough history: ${included} shares reach back ${opts.years ?? YEARS} years, and at least 20 and a currency rate are needed.`, excluded };
  const fund = db.prepare('select date, c from research_bars where symbol=? order by date').all(BENCH);
  return { ...longReport(D, { excluded, included, requestedYears: opts.years ?? YEARS, shortened, survivorship: survivorship(D, fund) }), picks: pickTest(D) };
}
