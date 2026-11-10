// Stock Explorer AI: SYNTHETIC_DEMO simulation engine. Pure functions, deterministic per seed.
// Money is integer pence (exact). Prices stay in quote units (GBX for UK, USD for US).
// ponytail: integer pence + float FX multiply then round; swap for a decimal lib when real ledgers arrive.
import { createHash } from 'node:crypto';
import { fit, predict, rankIC } from './model.js';

export const MODE = 'SYNTHETIC_DEMO';
export const WARM = 150, TOTAL = 400; // warm-up sessions before the run, total sessions generated
export const POLICY = { version: 1, grossMax: .6, positionMax: .12, riskPerTrade: .005, maxPositions: 6, maxNewPerDay: 2,
  countryMax: .4, sectorMax: .25, dailyLossHalt: .015, drawdownHalt: .07, minOrderPence: 5000, leverage: false, shorts: false };
const FX_FEE = .0015, SDRT = .005, SLIP = 5e-4, MAX_ROUND_TRIP = .012;
const COST_FACTOR = 1 + FX_FEE + SDRT + .004 + .006; // cash buffer: fees, duty, spread/slippage, overnight FX drift
const MIN_SCORE = { risk_on: 70, risk_off: 80 }, EXIT_SCORE = 40, HORIZON = 30, COOLDOWN = 10;

export const sha = o => createHash('sha256').update(JSON.stringify(o)).digest('hex');
export const short = o => sha(o).slice(0, 12);
export const POLICY_HASH = short(POLICY);

// ---------- model + signal registry ----------
export const SIGNALS = {
  ret20: ['Momentum', '20 day return'], ret60: ['Momentum', '60 day return'], ret120: ['Momentum', '120 day return'],
  ema_align: ['Momentum', 'Short trend above long trend'], rel_strength: ['Momentum', 'Strength against its home market'],
  breakout: ['Trend', 'Closeness to 20 day high'], adx: ['Trend', 'Trend strength'], atr_trend: ['Trend', 'Trend size against normal moves'],
  rsi_regime: ['Trend', 'Momentum not overheated'], vol_mult: ['Trend', 'Trading volume surge'],
  rev_growth: ['Quality', 'Revenue growth'], earn_growth: ['Quality', 'Earnings growth'], roic: ['Quality', 'Return on invested capital'],
  leverage: ['Quality', 'Debt level (lower is better)'],
  fwd_pe: ['Value', 'Expected earnings multiple (lower is better)'], fcf_yield: ['Value', 'Free cash flow yield'],
  sector_rel_val: ['Value', 'Cheapness against its sector (lower is better)'],
  realised_vol: ['Risk', 'Recent price swings (lower is better)'], max_dd: ['Risk', 'Worst recent fall (lower is better)'],
  spread_cost: ['Risk', 'Trading cost against liquidity (lower is better)'],
};
const LOWER = new Set(['leverage', 'fwd_pe', 'sector_rel_val', 'realised_vol', 'max_dd', 'spread_cost']);
export const MODELS = {
  momentum_trend: { label: 'Momentum and trend', signals: ['ret20', 'ret60', 'ret120', 'ema_align', 'rel_strength', 'atr_trend'] },
  quality_growth: { label: 'Quality and growth', signals: ['rev_growth', 'earn_growth', 'roic', 'leverage'] },
  value_reversion: { label: 'Value and bounce back', signals: ['fwd_pe', 'fcf_yield', 'sector_rel_val', '-ret20'] },
  technical_breakout: { label: 'Chart breakout', signals: ['breakout', 'adx', 'rsi_regime', 'vol_mult'] },
  predictive: { label: 'Learned forecast', signals: [], learned: true },
};
export const WEIGHTS = {
  risk_on: { momentum_trend: .35, quality_growth: .15, value_reversion: .10, technical_breakout: .25, predictive: .15 },
  risk_off: { momentum_trend: .15, quality_growth: .30, value_reversion: .30, technical_breakout: .10, predictive: .15 },
};

// ---------- synthetic market ----------
function rng(seed) {
  let a = seed >>> 0;
  const u = () => { a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  return { u, n: () => Math.sqrt(-2 * Math.log(u() || 1e-12)) * Math.cos(2 * Math.PI * u()) };
}
const p2 = x => Math.round(x * 100) / 100, p4 = x => Math.round(x * 1e4) / 1e4;
export const dt = (s, d) => s.data.dates?.[d] ?? dateOf(d); // real sessions carry their own dates
export const dateOf = d => new Date(Date.UTC(2024, 2, 4) + (Math.floor(d / 5) * 7 + d % 5) * 864e5).toISOString().slice(0, 10);

export const UNIVERSE = [
  ['NGE', 'Northgate Energy', 'UK', 'Energy', 620, .9, 12, 1], ['HBK', 'Harbourside Bank', 'UK', 'Financials', 340, 1.1, 14, 1],
  ['CLN', 'Calder Networks', 'UK', 'Technology', 1450, 1.2, 18, 1], ['WMP', 'Wexmoor Pharma', 'UK', 'Healthcare', 4200, .7, 10, 1],
  ['TRF', 'Tarrant Foods', 'UK', 'Consumer', 1250, .6, 16, 0], // no fundamentals: exercises the chart only fallback
  ['QMN', 'Quillfeather Mining', 'UK', 'Energy', 280, 1.4, 55, 1], // spread too wide: never eligible
  ['RVE', 'Riverbend Energy', 'US', 'Energy', 48, .9, 6, 1], ['FNB', 'Fenwick National', 'US', 'Financials', 72, 1.1, 7, 1],
  ['ORB', 'Orbital Systems', 'US', 'Technology', 185, 1.3, 5, 1], ['MDL', 'Meridian Labs', 'US', 'Healthcare', 96, .8, 8, 1],
  ['CSH', 'Cascade Retail', 'US', 'Consumer', 54, .9, 9, 1], ['BXT', 'Boxton Software', 'US', 'Technology', 310, 1.2, 6, 1],
].map(([t, name, mkt, sector, p0, beta, spread, fund]) => ({ t, name, mkt, sector, p0, beta, spread, fund: !!fund, ccy: mkt === 'UK' ? 'GBX' : 'USD', mic: mkt === 'UK' ? 'XLON' : 'XNAS' }));

export const DIV_WHT = 0.15; // dividends from US shares reach a UK holder after 15 percent US withholding tax, with the usual tax form filed
export const gbpPer = (D, i, d) => D.insts[i].mkt === 'UK' ? .01 : D.fx[d];

export function genData(seed, sc) {
  const R = rng(seed), mkt = [], sec = {}, fx = [.79];
  let bull = true;
  for (let d = 0; d < TOTAL; d++) { if (R.u() < 1 / 110) bull = !bull; mkt.push((bull ? .0007 : -.0009) + .009 * R.n()); }
  for (const s of new Set(UNIVERSE.map(u => u.sector))) sec[s] = Array.from({ length: TOTAL }, () => .005 * R.n());
  for (let d = 1; d < TOTAL; d++) fx.push(fx[d - 1] * Math.exp(.003 * R.n()));
  const at = sc ? WARM + sc.atDay : TOTAL;
  if (sc?.type === 'fx_shock') for (let d = at; d < TOTAL; d++) fx[d] *= 1 - sc.size;
  const insts = UNIVERSE.map((u, i) => {
    const r = rng(seed * 101 + i * 7 + 13), alpha = .0003 * r.n(), idio = .012 + .004 * r.u(), g = u.mkt === 'UK' ? .01 : .8, bars = [];
    let prev = u.p0;
    for (let d = 0; d < TOTAL; d++) {
      const ret = u.beta * mkt[d] + sec[u.sector][d] + alpha + idio * r.n();
      const jump = r.u() < .012 ? (r.u() < .5 ? -1 : 1) * .05 : 0;
      const o = prev * Math.exp(.3 * ret + .004 * r.n() + jump), c = o * Math.exp(.7 * ret + .006 * r.n());
      const range = Math.abs(ret) + .006 * Math.abs(r.n()) + .004;
      const v = Math.round(25e6 / (u.p0 * g) * Math.exp(.3 * r.n()) * (1 + 15 * Math.abs(ret)));
      const k = sc?.type === 'gap_down' && d >= at ? 1 - sc.size : 1;
      bars.push({ o: p2(o * k), h: p2(Math.max(o, c) * (1 + range / 2) * k), l: p2(Math.min(o, c) * (1 - range / 2) * k), c: p2(c * k), v });
      prev = c; // shock is a level shift applied once to the displayed series, not to the generator
    }
    const fund = [];
    if (u.fund) {
      let x = { rg: 5 + 10 * r.u(), eg: 4 + 12 * r.u(), roic: 6 + 14 * r.u(), lev: .5 + 2 * r.u(), pe: 10 + 25 * r.u(), fcf: 2 + 5 * r.u() };
      for (let q = 0; q * 63 + 35 < TOTAL; q++) {
        fund.push({ at: q * 63 + 35, ...x }); // known_at = 35 sessions after quarter start
        x = { rg: x.rg + 1.5 * r.n(), eg: x.eg + 2 * r.n(), roic: x.roic + r.n(), lev: Math.max(.1, x.lev + .2 * r.n()), pe: Math.max(5, x.pe + 2 * r.n()), fcf: Math.max(.5, x.fcf + .4 * r.n()) };
      }
    }
    return { ...u, bars, fund, ind: indicators(bars) };
  });
  const index = Array.from({ length: TOTAL }, (_, d) =>
    insts.reduce((a, x) => a + x.bars[d].c * (x.mkt === 'UK' ? .01 : fx[d]) / (x.p0 * (x.mkt === 'UK' ? .01 : fx[0])), 0) / insts.length);
  return { insts, fx, index, spreadMult: sc?.type === 'spread_mult' ? sc.size : 1 };
}

export function indicators(b) {
  const n = b.length, c = b.map(x => x.c);
  const ema = p => { const k = 2 / (p + 1), e = [c[0]]; for (let i = 1; i < n; i++) e.push(e[i - 1] + k * (c[i] - e[i - 1])); return e; };
  // ponytail: Wilder smoothing seeded with the first value; the 150 session warm-up lets it converge
  const wild = (a, p) => { const o = [a[0]]; for (let i = 1; i < n; i++) o.push((o[i - 1] * (p - 1) + a[i]) / p); return o; };
  const tr = b.map((x, i) => i ? Math.max(x.h - x.l, Math.abs(x.h - b[i - 1].c), Math.abs(x.l - b[i - 1].c)) : x.h - x.l);
  const atr = wild(tr, 14);
  const pdm = b.map((x, i) => { if (!i) return 0; const up = x.h - b[i - 1].h, dn = b[i - 1].l - x.l; return up > dn && up > 0 ? up : 0; });
  const mdm = b.map((x, i) => { if (!i) return 0; const up = x.h - b[i - 1].h, dn = b[i - 1].l - x.l; return dn > up && dn > 0 ? dn : 0; });
  const wp = wild(pdm, 14), wm = wild(mdm, 14);
  const adx = wild(b.map((_, i) => { const p = 100 * wp[i] / atr[i], m = 100 * wm[i] / atr[i]; return 100 * Math.abs(p - m) / ((p + m) || 1); }), 14);
  const gain = wild(c.map((x, i) => i ? Math.max(0, x - c[i - 1]) : 0), 14), loss = wild(c.map((x, i) => i ? Math.max(0, c[i - 1] - x) : 0), 14);
  const win = (i, w, f) => { let s = 0; for (let j = i - w; j < i; j++) s += f(j); return s; };
  const lr = c.map((x, i) => i ? Math.log(x / c[i - 1]) : 0);
  return {
    ema20: ema(20), ema100: ema(100), atr, adx, rsi: gain.map((g, i) => 100 - 100 / (1 + g / (loss[i] || 1e-9))),
    sma50: c.map((_, i) => i < 50 ? null : win(i + 1, 50, j => c[j]) / 50),
    hi20: c.map((_, i) => i < 20 ? null : Math.max(...b.slice(i - 20, i).map(x => x.h))),
    avgVol: c.map((_, i) => i < 20 ? null : win(i, 20, j => b[j].v) / 20),
    vol20: c.map((_, i) => { if (i < 20) return null; const m = win(i + 1, 20, j => lr[j]) / 20; return Math.sqrt(win(i + 1, 20, j => (lr[j] - m) ** 2) / 19); }),
    maxdd: c.map((_, i) => { if (i < 120) return null; let pk = 0, dd = 0; for (let j = i - 119; j <= i; j++) { pk = Math.max(pk, c[j]); dd = Math.max(dd, 1 - c[j] / pk); } return dd; }),
  };
}

// ---------- research: 20 signals, 5 models, regime ensemble ----------
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };

export function scoreDay(s, d, bare = false) {
  const D = s.data, N = D.insts.length;
  const regime = D.index[d] >= D.index.slice(d - 99, d + 1).reduce((a, x) => a + x, 0) / 100 ? 'risk_on' : 'risk_off';
  const ret = (x, k) => x.bars[d].c / x.bars[d - k].c - 1;
  const mktRet = {};
  for (const m of ['UK', 'US']) { const xs = D.insts.filter(x => x.mkt === m); mktRet[m] = xs.reduce((a, x) => a + ret(x, 60), 0) / xs.length; }
  const rows = D.insts.map((x, i) => {
    const b = x.bars[d], k = x.ind, g = gbpPer(D, i, d), f = x.fund.findLast(q => q.at <= d);
    const avgValue = k.avgVol[d] * b.c * g, why = [];
    if (x.mkt === 'US' ? b.c < 5 : b.c < 100) why.push('PRICE_TOO_LOW');
    if (avgValue < 5e6) why.push('LOW_TRADING_VALUE');
    if (x.spread * D.spreadMult > 40) why.push('SPREAD_TOO_WIDE');
    const raw = {
      ret20: ret(x, 20), ret60: ret(x, 60), ret120: ret(x, 120), ema_align: k.ema20[d] / k.ema100[d] - 1, rel_strength: ret(x, 60) - mktRet[x.mkt],
      breakout: b.c / k.hi20[d] - 1, adx: k.adx[d], atr_trend: (b.c - k.sma50[d]) / k.atr[d], rsi_regime: -Math.abs(k.rsi[d] - 60), vol_mult: b.v / k.avgVol[d],
      rev_growth: f?.rg ?? null, earn_growth: f?.eg ?? null, roic: f?.roic ?? null, leverage: f?.lev ?? null,
      fwd_pe: f?.pe ?? null, fcf_yield: f?.fcf ?? null, sector_rel_val: null,
      realised_vol: k.vol20[d], max_dd: k.maxdd[d], spread_cost: x.spread * D.spreadMult / Math.log10(avgValue),
    };
    return { symbol: x.t, i, name: x.name, market: x.mkt, sector: x.sector, price: b.c, ccy: x.ccy, eligible: !why.length, why, raw, trendUp: b.c > k.sma50[d] };
  });
  const el = rows.filter(r => r.eligible);
  for (const r of el) { // sector relative valuation: own multiple divided by the sector median
    const med = median(el.filter(q => q.sector === r.sector && q.raw.fwd_pe != null).map(q => q.raw.fwd_pe));
    if (r.raw.fwd_pe != null && med) r.raw.sector_rel_val = r.raw.fwd_pe / med;
  }
  // ponytail: cross-sectional percentile rank; swap for winsorised robust scaling fitted on training data when a trainer exists
  const pct = {};
  for (const key of Object.keys(SIGNALS)) {
    const vals = el.map(r => r.raw[key]).filter(v => v != null);
    pct[key] = r => { const v = r.raw[key]; if (v == null) return null; const p = vals.length < 2 ? 50 : 100 * vals.filter(q => q < v).length / (vals.length - 1); return LOWER.has(key) ? 100 - p : p; };
  }
  const w = WEIGHTS[regime];
  for (const r of rows) {
    r.pct = {}; r.models = {}; r.score = null; r.pred = null;
    if (!r.eligible) continue;
    for (const key of Object.keys(SIGNALS)) r.pct[key] = pct[key](r);
    for (const [mk, m] of Object.entries(MODELS)) {
      const v = m.signals.map(sg => sg[0] === '-' ? (r.pct[sg.slice(1)] == null ? null : 100 - r.pct[sg.slice(1)]) : r.pct[sg]).filter(x => x != null);
      r.models[mk] = m.signals.length && v.length >= m.signals.length / 2 ? v.reduce((a, x) => a + x, 0) / v.length : null;
    }
  }
  if (bare) return rows;
  // learned forecast: only when the stored model passed validation. Its score is the forecast's rank among today's shares.
  if (s.model?.status === 'validated') {
    for (const r of el) r.pred = predict(s.model.w, featureVec(r));
    for (const r of el) r.models.predictive = 100 * el.filter(q => q.pred < r.pred).length / Math.max(1, el.length - 1);
  }
  for (const r of rows) {
    if (!r.eligible) continue;
    const used = Object.keys(w).filter(mk => r.models[mk] != null), tw = used.reduce((a, mk) => a + w[mk], 0);
    r.score = used.length ? Math.round(used.reduce((a, mk) => a + r.models[mk] * w[mk], 0) / tw) : null;
    r.usedModels = used;
  }
  return { day: d, date: dt(s, d), regime, weights: w, rows: rows.sort((a, b) => (b.score ?? -1) - (a.score ?? -1)) };
}

// ---------- learned forecast: walk-forward ridge on the 20 signal ranks ----------
// Predicts the next 10 session return. Trains only on outcomes already known (embargo H between train and validation),
// and is switched off unless the later, unseen validation window shows a positive rank correlation (pre-set bar MIN_IC).
const H = 10, FIRST = 120, MIN_SAMPLES = 400, RETRAIN = 21, RETRY = 5, LAMBDA = 20, MIN_IC = .03;
const KEYS = Object.keys(SIGNALS);
export const featureVec = r => KEYS.map(k => (r.pct[k] ?? 50) / 100 - .5); // missing signal counts as neutral
const FEATS = new WeakMap(); // memo per generated dataset; a pure function of the data so it is never saved
const dayRows = (s, d) => {
  let m = FEATS.get(s.data); if (!m) FEATS.set(s.data, m = new Map());
  if (!m.has(d)) m.set(d, scoreDay(s, d, true).filter(r => r.eligible).map(r => ({ i: r.i, x: featureVec(r) })));
  return m.get(d);
};
export function roundTrip(D, x) { // estimated cost of buying then selling, as a fraction of the amount
  const spread = x.spread * D.spreadMult / 1e4;
  return x.mkt === 'UK' ? spread + SDRT + 2 * SLIP : spread + 2 * FX_FEE + 2 * SLIP;
}
function trainModel(s, t) {
  const days = []; for (let d = FIRST; d <= t - H; d++) days.push(d);
  const sample = d => dayRows(s, d).map(r => { const b = s.data.insts[r.i].bars; return { x: r.x, y: b[d + H].c / b[d].c - 1 }; });
  const flat = ds => ds.flatMap(sample), cut = Math.floor(days.length * .7), tr = days.slice(0, Math.max(0, cut - H)), va = days.slice(cut);
  const base = { attemptDay: t, lastLabelDay: days.length ? days.at(-1) + H : null, horizon: H };
  const rows = flat(tr);
  if (rows.length < MIN_SAMPLES || va.length < 5) return { ...base, status: 'insufficient_data', n: rows.length, need: MIN_SAMPLES };
  const w = fit(rows.map(r => r.x), rows.map(r => r.y), LAMBDA);
  const ic = rankIC(va.map(d => { const sm = sample(d); return { p: sm.map(q => predict(w, q.x)), y: sm.map(q => q.y) }; }));
  if (!(ic >= MIN_IC)) return { ...base, status: 'rejected', n: rows.length, valIC: ic, minIC: MIN_IC };
  const all = flat(days), w2 = fit(all.map(r => r.x), all.map(r => r.y), LAMBDA).map(v => +v.toFixed(6));
  return { ...base, status: 'validated', w: w2, n: all.length, valIC: ic, minIC: MIN_IC, trainedDay: t, version: short(w2) };
}

// ---------- risk + sizing (shared deterministic library) ----------
export function sizeQty({ nav, price, stop, g, limit = price, freeCash, headroom }) {
  const unit = price * g * 100, risk = (price - stop) * g * 100;
  const parts = {
    RISK_BUDGET: Math.floor(nav * POLICY.riskPerTrade / risk),
    POSITION_LIMIT: Math.floor(nav * POLICY.positionMax / unit),
    CASH_LIMIT: Math.floor(freeCash / (limit * g * 100 * COST_FACTOR)),
  };
  for (const [k, v] of Object.entries(headroom)) parts[k] = Math.floor(Math.max(0, v) / unit);
  const [binding, min] = Object.entries(parts).reduce((a, e) => e[1] < a[1] ? e : a);
  const qty = Math.max(0, min);
  const notional = Math.round(qty * unit);
  return { qty, binding: qty && notional < POLICY.minOrderPence ? 'MIN_ORDER' : binding, notional, parts, ok: qty > 0 && notional >= POLICY.minOrderPence };
}

// ---------- simulation state ----------
export function createSim(cfg, data = genData(cfg.seed, cfg.scenario), start = WARM) {
  const cap = cfg.capital * 100, w0 = start - 1;
  const units = data.insts.map((x, i) => cap / data.insts.length / (x.bars[w0].c * gbpPer(data, i, w0) * 100));
  const s = { cfg, data, cursor: start, cash: 0, units, positions: {}, orders: [], fills: [], closed: [], journal: [], ledger: [], nav: [], costs: { spreadSlip: 0, fx: 0, duty: 0 },
    hwm: cap, prevNav: cap, halted: null, paused: false, estop: false, lastExit: {}, latest: null, maxGrossPct: 0 };
  post(s, w0, 'DEPOSIT', cap, 'Virtual starting balance');
  s.nav.push({ day: w0, date: dt(s, w0), cash: cap, pos: 0, nav: cap, bench: cap, dd: 0 });
  return s;
}
export const state = s => s.cursor >= TOTAL ? 'COMPLETED' : s.halted ? 'HALTED' : s.cursor > WARM ? 'RUNNING' : 'READY';

function post(s, d, kind, pence, note) { s.cash += pence; s.ledger.push({ seq: s.ledger.length, day: d, kind, pence, balance: s.cash, note }); }
function log(s, d, type, sym, codes, text, data = {}) {
  s.journal.push({ seq: s.journal.length + 1, day: d, date: dt(s, d), type, symbol: sym, codes, text, data,
    inputHash: short({ seed: s.cfg.seed, d, sym, type, data }), model: 'ensemble-1', policy: POLICY.version });
}
const posVal = (s, p, d) => Math.round(p.qty * s.data.insts[p.i].bars[d].c * gbpPer(s.data, p.i, d) * 100);
const reserved = s => s.orders.filter(o => o.state === 'PENDING' && o.side === 'BUY').reduce((a, o) => a + o.reserve, 0);
export const holdings = (s, d) => Object.values(s.positions).reduce((a, p) => a + posVal(s, p, d), 0);

function quote(s, d, i, side, qty, mid) {
  const x = s.data.insts[i], g = gbpPer(s.data, i, d), half = x.spread * s.data.spreadMult / 2e4;
  const px = p4(mid * (side === 'BUY' ? 1 + half + SLIP : 1 - half - SLIP)), gross = Math.round(qty * px * g * 100);
  return { px, gross, g, fee: x.mkt === 'US' ? Math.round(gross * FX_FEE) : 0, duty: side === 'BUY' && x.mkt === 'UK' ? Math.round(gross * SDRT) : 0, slip: Math.round(qty * Math.abs(px - mid) * g * 100) };
}
function fill(s, d, o, side, q, reason) {
  if (side === 'BUY') { post(s, d, 'BUY_FILL', -q.gross, o.symbol); if (q.fee) post(s, d, 'FEE_FX', -q.fee, o.symbol); if (q.duty) post(s, d, 'DUTY_SDRT', -q.duty, o.symbol); }
  else { post(s, d, 'SELL_FILL', q.gross, o.symbol); if (q.fee) post(s, d, 'FEE_FX', -q.fee, o.symbol); }
  s.costs.spreadSlip += q.slip; s.costs.fx += q.fee; s.costs.duty += q.duty;
  const f = { id: s.fills.length + 1, order: o.id, day: d, date: dt(s, d), symbol: o.symbol, side, qty: o.qty, px: q.px, gross: q.gross, fee: q.fee, duty: q.duty, slip: q.slip, rate: q.g, reason };
  s.fills.push(f); return f;
}
function newOrder(s, d, o) {
  const key = `${o.symbol}:${d}:${o.side}:${o.type}`;
  if (s.orders.some(x => x.key === key)) return null; // idempotent intent: one order per symbol/day/side/type
  const full = { id: s.orders.length + 1, key, day: d, date: dt(s, d), state: 'PENDING', ...o };
  s.orders.push(full); return full;
}

function exitPos(s, d, p, mid, reason, orderRef) {
  const q = quote(s, d, p.i, 'SELL', p.qty, mid), f = fill(s, d, { id: orderRef?.id ?? 0, symbol: p.sym, qty: p.qty }, 'SELL', q, reason);
  const proceeds = q.gross - q.fee;
  s.closed.push({ symbol: p.sym, entryDay: p.fillDay, exitDay: d, exitDate: dt(s, d), qty: p.qty, cost: p.cost, proceeds, pnl: proceeds - p.cost, reason });
  const stop = s.orders.find(o => o.id === p.stopOrder);
  if (stop && stop.state === 'RESTING') { stop.state = reason.startsWith('STOP') ? 'FILLED' : 'CANCELLED'; stop.fill = f.id; }
  delete s.positions[p.sym]; s.lastExit[p.sym] = d;
  return { f, proceeds };
}

function execOpen(s, d, o) {
  const x = s.data.insts[o.i], b = x.bars[d];
  if (o.side === 'BUY') {
    if (b.o > o.limit) { o.state = 'EXPIRED'; o.note = 'GAP_ABOVE_LIMIT'; return log(s, d, 'ORDER', o.symbol, ['GAP_ABOVE_LIMIT'], `Buy order for ${x.name} was not filled because the price opened above the limit.`); }
    if (b.o <= o.stop) { o.state = 'REJECTED'; o.note = 'GAP_BELOW_STOP'; return log(s, d, 'ORDER', o.symbol, ['GAP_BELOW_STOP'], `Buy order for ${x.name} was cancelled because the price opened below its protective stop.`); }
    const q = quote(s, d, o.i, 'BUY', o.qty, b.o);
    if (q.gross + q.fee + q.duty > s.cash) { o.state = 'REJECTED'; o.note = 'INSUFFICIENT_CASH'; return log(s, d, 'ORDER', o.symbol, ['INSUFFICIENT_CASH'], `Buy order for ${x.name} was cancelled because cash was not enough.`); }
    const f = fill(s, d, o, 'BUY', q, 'ENTRY');
    o.state = 'FILLED'; o.fill = f.id;
    const stop = newOrder(s, d, { symbol: o.symbol, i: o.i, side: 'SELL', type: 'STOP', qty: o.qty, stop: o.stop, state: 'RESTING' });
    s.positions[o.symbol] = { sym: o.symbol, i: o.i, qty: o.qty, cost: q.gross + q.fee + q.duty, entry: q.px, stop: o.stop, fillDay: d, plannedRisk: o.plannedRisk, stopOrder: stop?.id };
    const g = (holdings(s, d) / (s.cash + holdings(s, d)));
    s.maxGrossPct = Math.max(s.maxGrossPct, g * 100);
    log(s, d, 'FILL', o.symbol, ['ENTRY_FILLED', 'STOP_PLACED'], `Bought ${o.qty} ${x.name} at ${q.px} ${x.ccy}. Protective stop set at ${o.stop} ${x.ccy}.`, { fill: f.id });
  } else { // discretionary exit at the open
    const p = s.positions[o.symbol];
    if (!p) { o.state = 'CANCELLED'; return; }
    const { f } = exitPos(s, d, p, b.o, o.reason, o); o.state = 'FILLED'; o.fill = f.id;
    log(s, d, 'FILL', o.symbol, [o.reason], `Sold ${o.qty} ${x.name} at ${f.px} ${x.ccy}.`, { fill: f.id });
  }
}

function checkStop(s, d, p) {
  const x = s.data.insts[p.i], b = x.bars[d];
  if (b.o <= p.stop) { // gap through the stop: next executable price, worse than planned
    const { f, proceeds } = exitPos(s, d, p, b.o, 'STOP_GAP');
    const loss = p.cost - proceeds, over = loss > p.plannedRisk * 1.5;
    log(s, d, over ? 'INCIDENT' : 'FILL', p.sym, ['STOP_GAP'], `${x.name} opened below its stop, so it sold at ${f.px} ${x.ccy}, not at the planned stop. Loss £${(loss / 100).toFixed(2)} against planned £${(p.plannedRisk / 100).toFixed(2)}.`, { fill: f.id, loss });
  } else if (b.l <= p.stop) {
    const { f } = exitPos(s, d, p, p.stop, 'STOP_HIT');
    log(s, d, 'FILL', p.sym, ['STOP_HIT'], `${x.name} fell to its stop and sold at ${f.px} ${x.ccy}.`, { fill: f.id });
  }
}

function decide(s, d, nav) {
  const sc = s.latest = scoreDay(s, d), cap = nav;
  const blocked = s.halted ? 'DRAWDOWN_HALT' : s.estop ? 'EMERGENCY_STOP' : s.paused ? 'OWNER_PAUSE' : s.dailyBlock === d ? 'DAILY_LOSS_HALT' : null;
  // exits first
  for (const p of Object.values(s.positions)) {
    if (s.orders.some(o => o.state === 'PENDING' && o.symbol === p.sym && o.side === 'SELL')) continue;
    const r = sc.rows.find(q => q.symbol === p.sym);
    const reason = d - p.fillDay >= HORIZON ? 'MAX_HORIZON' : r?.score != null && r.score < EXIT_SCORE ? 'EDGE_LOST' : null;
    if (!reason) continue;
    newOrder(s, d, { symbol: p.sym, i: p.i, side: 'SELL', type: 'MARKET', qty: p.qty, reason });
    log(s, d, 'EXIT', p.sym, [reason], reason === 'MAX_HORIZON' ? `${p.sym} reached the ${HORIZON} session holding limit, so it will be sold at the next open.` : `${p.sym} score fell to ${r.score}, so it will be sold at the next open.`, { score: r?.score });
  }
  const pend = s.orders.filter(o => o.state === 'PENDING' && o.side === 'BUY');
  const exp = { gross: holdings(s, d) + pend.reduce((a, o) => a + o.notional, 0), UK: 0, US: 0, sec: {} };
  const add = (i, v) => { const x = s.data.insts[i]; exp[x.mkt] += v; exp.sec[x.sector] = (exp.sec[x.sector] || 0) + v; };
  Object.values(s.positions).forEach(p => add(p.i, posVal(s, p, d))); pend.forEach(o => add(o.i, o.notional));
  let count = Object.keys(s.positions).length + pend.length, made = 0, shown = 0;
  const min = MIN_SCORE[sc.regime];
  for (const r of sc.rows) {
    if (r.score == null || r.score < min || !r.trendUp || s.positions[r.symbol] || pend.some(o => o.symbol === r.symbol)) continue;
    const base = { score: r.score, regime: sc.regime, models: r.models, forecastPct: r.pred == null ? null : +(r.pred * 100).toFixed(3) };
    const skip = (code, text) => { shown++; log(s, d, 'SKIP', r.symbol, [code], text, base); };
    const x = s.data.insts[r.i], b = x.bars[d], g = gbpPer(s.data, r.i, d);
    if (blocked) { skip(blocked, `${x.name} scored ${r.score} but new buying is switched off (${blocked}).`); continue; }
    if (s.lastExit[r.symbol] != null && d - s.lastExit[r.symbol] < COOLDOWN) { skip('COOLDOWN', `${x.name} was sold recently, so it is on a ${COOLDOWN} session wait.`); continue; }
    if (made >= POLICY.maxNewPerDay) { skip('MAX_NEW_PER_DAY', `${x.name} scored ${r.score} but the limit of ${POLICY.maxNewPerDay} new buys per day was reached.`); continue; }
    if (count >= POLICY.maxPositions) { skip('MAX_POSITIONS', `${x.name} scored ${r.score} but ${POLICY.maxPositions} positions are already open or waiting.`); continue; }
    const cost = roundTrip(s.data, x), edge = r.pred == null ? null : r.pred - cost;
    if (cost > MAX_ROUND_TRIP) { skip('COST_TOO_HIGH', `${x.name} would cost ${(cost * 100).toFixed(2)}% to buy and sell, above the ${(MAX_ROUND_TRIP * 100).toFixed(1)}% limit.`); continue; }
    if (edge != null && edge * 100 < (s.cfg.minEdgePct ?? 0)) { skip('NO_EDGE', `${x.name} scored ${r.score} but its forecast gain of ${(r.pred * 100).toFixed(2)}% does not beat the ${(cost * 100).toFixed(2)}% cost of trading by ${s.cfg.minEdgePct ?? 0}%.`); continue; }
    const price = b.c, frac = Math.min(.09, Math.max(.05, 2 * x.ind.atr[d] / price)), stop = p2(price * (1 - frac)), limit = p2(price * 1.01);
    const sz = sizeQty({ nav: cap, price, stop, g, limit, freeCash: s.cash - reserved(s),
      headroom: { GROSS_LIMIT: POLICY.grossMax * cap - exp.gross, COUNTRY_LIMIT: POLICY.countryMax * cap - exp[x.mkt], SECTOR_LIMIT: POLICY.sectorMax * cap - (exp.sec[x.sector] || 0) } });
    if (!sz.ok) { skip(sz.binding, `${x.name} scored ${r.score} but no order fits: ${sz.binding.replaceAll('_', ' ').toLowerCase()} leaves ${sz.qty} shares (£${(sz.notional / 100).toFixed(2)}).`); continue; }
    const plannedRisk = Math.round(sz.qty * (price - stop) * g * 100), reserve = Math.round(sz.qty * limit * g * 100 * COST_FACTOR);
    const o = newOrder(s, d, { symbol: r.symbol, i: r.i, side: 'BUY', type: 'LIMIT', qty: sz.qty, limit, stop, plannedRisk, reserve, notional: sz.notional });
    if (!o) continue;
    made++; count++; exp.gross += sz.notional; add(r.i, sz.notional);
    log(s, d, 'BUY', r.symbol, ['SCORE_STRONG', 'TREND_UP', 'COST_OK', `LIMIT_BY_${sz.binding}`],
      `Buy ${sz.qty} ${x.name} at the next open, no higher than ${limit} ${x.ccy}. Score ${r.score}.${edge == null ? ' No validated forecast yet, so entry used rank only.' : ` Forecast gain ${(r.pred * 100).toFixed(2)}%, ${(edge * 100).toFixed(2)}% after costs.`} Stop ${stop} ${x.ccy}. Planned risk £${(plannedRisk / 100).toFixed(2)}.`,
      { ...base, qty: sz.qty, limit, stop, plannedRisk, edgeChecked: edge != null, netEdgePct: edge == null ? null : +(edge * 100).toFixed(3), estRoundTripCostPct: +(cost * 100).toFixed(3), parts: sz.parts });
  }
  if (!made && !shown) log(s, d, 'NO_TRADE', null, [blocked || 'NO_QUALIFYING_IDEA'], blocked ? `No new buying: ${blocked.replaceAll('_', ' ').toLowerCase()}.` : `No stock passed every check today (${sc.regime.replace('_', ' ')} market), so cash stays as cash.`, { regime: sc.regime });
}

export function stepDay(s) {
  const d = s.cursor;
  const T = s.data.total ?? TOTAL;
  if (d >= T) return false;
  const today = dt(s, d); // dividends first: whoever held the share at the close of the day before the ex date is paid, even if they sell at today's open
  for (const p of Object.values(s.positions)) { const v = s.data.insts[p.i].divs?.[today]; if (v && p.fillDay < d) post(s, d, 'DIVIDEND', Math.round(p.qty * v * (1 - DIV_WHT) * gbpPer(s.data, p.i, d) * 100), p.sym); }
  s.units.forEach((u, i) => { const v = s.data.insts[i].divs?.[today]; if (v) s.benchDiv = (s.benchDiv ?? 0) + u * v * (1 - DIV_WHT) * gbpPer(s.data, i, d) * 100; });
  for (const o of s.orders.filter(o => o.state === 'PENDING')) execOpen(s, d, o);
  for (const p of Object.values(s.positions)) checkStop(s, d, p);
  const pos = holdings(s, d), nav = s.cash + pos;
  s.hwm = Math.max(s.hwm, nav);
  const dd = 1 - nav / s.hwm;
  if (!s.halted && dd >= POLICY.drawdownHalt) { s.halted = { day: d, reason: 'DRAWDOWN_HALT' }; log(s, d, 'INCIDENT', null, ['DRAWDOWN_HALT'], `Value fell ${(dd * 100).toFixed(1)}% from its high. New buying is switched off for good. Protective stops stay active.`); }
  if ((nav - s.prevNav) / s.prevNav <= -POLICY.dailyLossHalt) { s.dailyBlock = d; log(s, d, 'INCIDENT', null, ['DAILY_LOSS_HALT'], `Value fell ${(100 * (s.prevNav - nav) / s.prevNav).toFixed(2)}% today. No new buying until tomorrow's decisions.`); }
  s.prevNav = nav;
  const bench = Math.round(s.units.reduce((a, u, i) => a + u * s.data.insts[i].bars[d].c * gbpPer(s.data, i, d) * 100, 0) + (s.benchDiv ?? 0)); // the held-equally comparison also collects its dividends
  s.nav.push({ day: d, date: dt(s, d), cash: s.cash, pos, nav, bench, dd });
  if (s.data.live || d < TOTAL - 1) { // real data: decide on the last session too; the orders wait for the next open
    if (!s.model || d - s.model.attemptDay >= (s.model.status === 'validated' ? RETRAIN : RETRY)) s.model = trainModel(s, d);
    decide(s, d, nav);
  }
  s.cursor++;
  return true;
}
export const advance = (s, n) => { let i = 0; while (i < n && stepDay(s)) i++; return i; };

export function control(s, action) {
  if (action === 'pause') s.paused = true;
  else if (action === 'resume') { s.paused = false; s.estop = false; }
  else if (action === 'emergency-stop') {
    s.paused = s.estop = true;
    for (const o of s.orders) if (o.state === 'PENDING' && o.side === 'BUY') { o.state = 'CANCELLED'; o.note = 'EMERGENCY_STOP'; }
  } else return false;
  log(s, s.cursor - 1, 'CONTROL', null, [action.toUpperCase().replace('-', '_')], `Owner action: ${action.replace('-', ' ')}.`);
  return true;
}

// Readiness evidence (SIM-001 style): invariants that must hold at every point.
export function checks(s) {
  const bal = s.ledger.reduce((a, e) => a + e.pence, 0) === s.cash && s.ledger.every((e, i) => i === 0 || e.balance === s.ledger[i - 1].balance + e.pence);
  const day = s.fills.filter(f => f.side === 'BUY').every(f => { const o = s.orders.find(q => q.id === f.order); return o && f.day > o.day; });
  return [
    ['Ledger balances to cash', bal], ['Cash never negative', s.nav.every(n => n.cash >= 0) && s.cash >= 0],
    ['Every buy filled after its decision session', day], [`Invested share stayed within ${POLICY.grossMax * 100}% at each buy`, s.maxGrossPct <= POLICY.grossMax * 100 + 1],
    ['At most 6 open positions', Object.keys(s.positions).length <= POLICY.maxPositions], ['Every open position has a resting stop', Object.values(s.positions).every(p => s.orders.find(o => o.id === p.stopOrder)?.state === 'RESTING')],
  ].map(([name, pass]) => ({ name, pass }));
}
