import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as S from '../src/shadow.js';
import * as L from '../src/longrun.js';

const NOW = Date.parse('2026-10-31T12:00:00Z'), U = S.UNIVERSE.filter(u => !S.isUK(u[0])).slice(0, 24);
const weekdays = (from, to) => { const o = []; for (let d = Date.parse(from); d <= Date.parse(to); d += 864e5) if (![0, 6].includes(new Date(d).getUTCDay())) o.push(new Date(d).toISOString().slice(0, 10)); return o; };
const noise = (a, b) => { let x = Math.imul(a * 2654435761 ^ b * 40503, 1597334677); x ^= x >>> 15; x = Math.imul(x, 2246822519); return ((x ^ x >>> 13) >>> 0) / 4294967296 - .5; };
const hash = s => [...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
// Fake EODHD: a deterministic walk per code from the requested start date. ADBE starts two years late, IBM is missing, MSFT has one 40 percent day.
const fake = async url => {
  if (url.includes('/api/splits/')) return { ok: true, status: 200, text: async () => '[]' };
  const [, code, ex] = /eod\/([A-Z]+)\.(US|FOREX)/.exec(url), from = /from=(\d{4}-\d{2}-\d{2})/.exec(url)[1], i = hash(code);
  if (code === 'IBM') return { ok: false, status: 404 };
  const start = code === 'ADBE' ? '2024-10-31' : from, rows = []; let c = 100 + i % 50;
  weekdays(start, '2026-10-30').forEach((date, k) => {
    const o = c * (1 + .004 * noise(i, k + 9000)); c = o * (1 + (i % 3 === 0 ? .0004 : 0) + .016 * noise(i, k)); if (code === 'MSFT' && k === 500) c *= 1.4;
    const fx = ex === 'FOREX'; rows.push(fx ? { date, open: 1.3, high: 1.31, low: 1.29, close: 1.3 + .01 * noise(99, k), adjusted_close: 1.3, volume: 0 } : { date, open: o, high: Math.max(o, c) * 1.004, low: Math.min(o, c) * .996, close: c, adjusted_close: c, volume: 1e7 });
  });
  return { ok: true, status: 200, text: async () => JSON.stringify(rows) };
};

test('long history: fetched into its own table, a failed or late share is left out and listed, and the report covers evidence, years, a full paper run and data breaks', async () => {
  const db = new DatabaseSync(':memory:'); S.init(db); L.init(db);
  const f = await L.fetchLong(db, { key: 'k', fetchImpl: fake, now: NOW, years: 4, universe: U });
  assert.equal(f.ok, true); assert.deepEqual(f.failed, ['IBM: HTTP_404']);
  assert.equal(db.prepare("select count(*) n from shadow_bars").get().n, 0, 'the paper run tables are never touched');
  const r = L.computeLong(db, { now: NOW, years: 4, universe: U });
  assert.equal(r.ok, true, r.reason); assert.equal(r.shares, U.length - 2);
  assert.deepEqual(Object.keys(r.picks.results), ['Current score', 'Momentum', 'Profitability']);
  assert.ok(r.excluded.some(x => x.symbol === 'ADBE' && /after the window/.test(x.why)) && r.excluded.some(x => x.symbol === 'IBM' && /no history/.test(x.why)) && r.excluded.some(x => x.symbol === 'AV.L'));
  assert.equal(r.evidence.length, 4); assert.ok(['supports', 'weak', 'none', 'not_enough_data'].includes(r.verdict));
  assert.ok(r.byYear.length >= 3 && r.byYear.every(y => /^\d{4}$/.test(y.year)));
  assert.ok(r.backtest.compare.days > 300 && r.backtest.trades >= 0 && r.backtest.model);
  assert.ok(r.breakCount >= 1 && r.breaks[0].symbol === 'MSFT' && r.breaks[0].move > .3, 'the injected 40 percent day is listed as a possible data break');
  assert.ok(r.survivorship && Math.abs(r.survivorship.basketPct - r.survivorship.benchPct - r.survivorship.gapPct) < 1e-9 && r.survivorship.years > 3, 'a fund in the same table gives the survivorship comparison');
  L.save(db, r); assert.equal(L.load(db).shares, r.shares);
  const short = L.computeLong(db, { now: NOW, years: 30, universe: U });
  assert.equal(short.ok, true, short.reason); assert.equal(short.shortened, true); assert.equal(short.requestedYears, 30); assert.ok(short.from > '2022', 'asking for more years than were fetched uses the longest window most shares reach, and says so');
  assert.equal(L.computeLong(db, { now: NOW, years: 30, universe: U.slice(0, 10) }).ok, false, 'too few shares with history is refused with a reason');
});

test('without a key nothing is fetched', async () => {
  const db = new DatabaseSync(':memory:'); assert.deepEqual(await L.fetchLong(db, { key: '', universe: U }), { ok: false, issues: ['NO_EODHD_KEY'] });
});

test('survivorship compares the basket with an equal weight fund in the same currency, and says nothing when the fund started late', () => {
  const dates = weekdays('2020-01-01', '2024-12-31'), n = dates.length, years = n / 252;
  const D = { dates, total: n, fx: dates.map(() => 0.8), index: dates.map((_, i) => Math.pow(2, i / (n - 1))) }; // the basket doubles
  const fund = dates.map((date, i) => ({ date, c: 100 * Math.pow(1.5, i / (n - 1)) })); // the fund grows by half over the same days
  const s = L.survivorship(D, fund);
  assert.ok(Math.abs(s.basketPct - (Math.pow(2, 1 / years) - 1) * 100) < 1e-6 && Math.abs(s.benchPct - (Math.pow(1.5, 1 / years) - 1) * 100) < 1e-6 && s.gapPct > 0);
  assert.equal(L.survivorship(D, fund.slice(100)), null); assert.equal(L.survivorship(D, []), null);
});
