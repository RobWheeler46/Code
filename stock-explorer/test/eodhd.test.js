import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as Eodhd from '../src/eodhd.js';

const NOW = Date.parse('2026-10-31T12:00:00Z');
const row = (date, c, extra = {}) => ({ date, open: c, high: c + 1, low: c - 1, close: c, adjusted_close: c - 0.5, volume: 100, ...extra });
const reply = rows => async () => ({ ok: true, status: 200, text: async () => JSON.stringify(rows) });

test('parse keeps finished days with good prices and drops today and bad rows', () => {
  const r = Eodhd.parse(JSON.stringify([row('2026-10-29', 100), row('2026-10-30', 101), row('2026-10-31', 102), row('2026-10-28', 0), row('bad', 5)]), { now: NOW });
  assert.deepEqual(r.bars.map(b => b.date), ['2026-10-29', '2026-10-30']);
  assert.equal(Eodhd.parse('nope', { now: NOW }).issues[0], 'BAD_JSON');
  assert.equal(Eodhd.parse('{}', { now: NOW }).issues[0], 'NOT_A_LIST');
  assert.equal(Eodhd.parse('[]', { now: NOW }).issues[0], 'NO_DATA');
});

test('fetch refuses without a key and reduces failures to codes that never contain the key', async () => {
  assert.equal((await Eodhd.fetchBars('AAPL', { key: '' })).issues[0], 'NO_EODHD_KEY');
  assert.equal((await Eodhd.fetchBars('a b', { key: 'k' })).issues[0], 'BAD_SYMBOL');
  assert.equal((await Eodhd.fetchBars('AAPL', { key: 'SECRETKEY', fetchImpl: async () => ({ ok: false, status: 401 }) })).issues[0], 'HTTP_401');
  const boom = await Eodhd.fetchBars('AAPL', { key: 'SECRETKEY', fetchImpl: async () => { throw new Error('https://eodhd.com/?api_token=SECRETKEY'); } });
  assert.equal(boom.issues[0], 'NETWORK'); assert.ok(!JSON.stringify(boom).includes('SECRETKEY'));
});

test('compare reports gaps, missing days and a share that failed, and one failure does not stop the rest', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('create table shadow_bars(symbol text not null, date text not null, o real, h real, l real, c real, v real, primary key(symbol, date))');
  const y = db.prepare('insert into shadow_bars values(?,?,?,?,?,?,?)');
  for (const [d, c] of [['2026-10-27', 100], ['2026-10-28', 100], ['2026-10-29', 100], ['2026-10-30', 100]]) { y.run('AAA', d, c, c + 1, c - 1, c, 1); y.run('BBB', d, c, c + 1, c - 1, c, 1); }
  const fetchImpl = async url => url.includes('/api/splits/') ? { ok: true, status: 200, text: async () => '[]' } : url.includes('/AAA.US') ? { ok: true, status: 200, text: async () => JSON.stringify([row('2026-10-27', 100), row('2026-10-28', 103), row('2026-10-30', 100)]) } : { ok: false, status: 404 };
  const out = await Eodhd.refresh(db, ['AAA', 'BBB'], { key: 'k', fetchImpl, now: NOW });
  assert.equal(out.fetched, 1); assert.deepEqual(out.failed, ['BBB: HTTP_404']);
  const c = Eodhd.compare(db, ['AAA', 'BBB']);
  assert.equal(c.bigOpenGaps, 1); assert.ok(c.meanHighPct > 0 && c.meanLowPct > 0); assert.equal(c.covered, 1); assert.equal(c.days, 3); assert.equal(c.bigGaps, 1); assert.equal(c.missingAtSecond, 1);
  assert.ok(Math.abs(c.worst[0].diffPct - 3) < 1e-9);
  assert.equal(c.rows.find(r => r.symbol === 'BBB').issue, 'HTTP_404');
  await Eodhd.refresh(db, ['BBB'], { key: 'k', fetchImpl: async u => u.includes('/api/splits/') ? { ok: true, status: 200, text: async () => '[]' } : reply([row('2026-10-29', 100)])(), now: NOW }); // a later success clears the reason
  assert.equal(Eodhd.compare(db, ['BBB']).rows[0].issue, null);
});

test('old prices are divided by later splits, and a share whose split list fails is refused rather than stored raw', async () => {
  const bars = [{ date: '2026-10-01', o: 1000, h: 1010, l: 990, c: 1000, v: 10 }, { date: '2026-10-20', o: 100, h: 101, l: 99, c: 100, v: 100 }];
  const adj = Eodhd.splitAdjust(bars, Eodhd.parseSplits('[{"date":"2026-10-10","split":"10.000000/1.000000"}]').splits);
  assert.equal(adj[0].c, 100); assert.equal(adj[0].v, 100); assert.equal(adj[1].c, 100);
  assert.equal(Eodhd.parseSplits('[{"date":"2026-10-10","split":"junk"}]').issue, 'BAD_SPLIT');
  const db = new DatabaseSync(':memory:'), fetchImpl = async u => u.includes('/api/splits/') ? { ok: false, status: 500 } : { ok: true, status: 200, text: async () => JSON.stringify([row('2026-10-29', 100)]) };
  const out = await Eodhd.refresh(db, ['AAA'], { key: 'k', fetchImpl, now: NOW });
  assert.deepEqual(out.failed, ['AAA: SPLITS_HTTP_500']); assert.equal(db.prepare('select count(*) n from shadow_bars_eodhd').get().n, 0);
});

test('failure codes read as plain sentences, and the usage reply keeps only counts', async () => {
  assert.match(Eodhd.plain('HTTP_401'), /rejected the key/); assert.match(Eodhd.plain('SPLITS_HTTP_429'), /too fast.*allowance/); assert.match(Eodhd.plain('HTTP_503'), /server problem/); assert.equal(Eodhd.plain('DATA_REVISED@2026-01-02'), null);
  assert.equal(Eodhd.explainIssues(['AAPL: DATA_REVISED@2026-01-02']), null);
  assert.match(Eodhd.explainIssues(['A: HTTP_401', 'B: HTTP_401', 'C: HTTP_404']), /rejected the key.*2 requests/);
  const u = await Eodhd.fetchUsage({ key: 'k', fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify({ email: 'a@b.c', apiRequests: 5, dailyRateLimit: 20, subscriptionType: 'free' }) }) });
  assert.deepEqual(u, { ok: true, used: 5, limit: 20, plan: 'free', date: null }); assert.ok(!JSON.stringify(u).includes('a@b.c'));
  assert.equal((await Eodhd.fetchUsage({ key: 'k', fetchImpl: async () => ({ ok: true, text: async () => '{}' }) })).ok, false);
});

test('London codes map to the LSE exchange and US ones stay on US', () => {
  assert.deepEqual(Eodhd.parts('VOD.L'), ['VOD', 'LSE']); assert.deepEqual(Eodhd.parts('BA.L'), ['BA', 'LSE']); assert.deepEqual(Eodhd.parts('BA'), ['BA', 'US']);
});

test('a fill test plan from one price, and a quote that says how old it is', async () => {
  const { plan, MAX_QUOTE_AGE_S } = await import('../src/fillplan.js');
  assert.deepEqual(plan(340.66), { limit: 347.47, stop: 323.63, exit: 333.85 }); assert.ok(MAX_QUOTE_AGE_S >= 900);
  const now = Date.parse('2026-11-02T15:00:00Z'), ok = body => ({ key: 'k', now, fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify(body) }) });
  assert.deepEqual(await Eodhd.fetchQuote('AAPL', ok({ close: 340.66, timestamp: now / 1000 - 600 })), { ok: true, price: 340.66, ageSec: 600 });
  assert.equal((await Eodhd.fetchQuote('AAPL', ok({ close: 'NA', timestamp: 'NA' }))).issue, 'BAD_QUOTE');
  assert.equal((await Eodhd.fetchQuote('AAPL', { key: '', now })).issue, 'NO_EODHD_KEY'); assert.equal((await Eodhd.fetchQuote('a b', { key: 'k', now })).issue, 'BAD_SYMBOL');
  assert.equal((await Eodhd.fetchQuote('AAPL', { key: 'k', now, fetchImpl: async () => ({ ok: false, status: 401 }) })).issue, 'HTTP_401');
});

test('a refused split list is asked for again without downloading the prices twice, and a share still refused after three asks is reported', async () => {
  const bars = [{ date: '2026-10-29', open: 1, high: 2, low: 1, close: 1.5, adjusted_close: 1.5, volume: 9 }, { date: '2026-10-30', open: 1, high: 2, low: 1, close: 1.6, adjusted_close: 1.6, volume: 9 }];
  let priceCalls = 0, splitCalls = 0, refuse = 2;
  const fetchImpl = async u => u.includes('/api/splits/') ? (++splitCalls <= refuse ? { ok: false, status: 429 } : { ok: true, status: 200, text: async () => '[]' }) : (priceCalls++, { ok: true, status: 200, text: async () => JSON.stringify(bars) });
  const now = Date.parse('2026-10-31T12:00:00Z'), r = await Eodhd.fetchPrimary('AAPL', { key: 'k', fetchImpl, now, rules: { minBars: 1 } });
  assert.equal(r.ok, true); assert.equal(priceCalls, 1, 'prices were downloaded once'); assert.equal(splitCalls, 3);
  splitCalls = 0; refuse = 99; const bad = await Eodhd.fetchPrimary('AAPL', { key: 'k', fetchImpl, now, rules: { minBars: 1 } });
  assert.equal(bad.ok, false); assert.equal(bad.issues[0], 'SPLITS_HTTP_429'); assert.equal(splitCalls, 3);
});

test('dividends: the split adjusted amount per share and the ex date are read, bad lists are refused, and a stored list reaches the engine data for US shares only', async () => {
  const ok = Eodhd.parseDividends(JSON.stringify([{ date: '2026-08-01', value: 0.25, unadjustedValue: 0.5 }, { date: '2026-05-01', unadjustedValue: 0.24 }]));
  assert.deepEqual(ok.divs, [{ date: '2026-08-01', amount: 0.25 }, { date: '2026-05-01', amount: 0.24 }]);
  assert.equal(Eodhd.parseDividends('{}').ok, false); assert.equal(Eodhd.parseDividends(JSON.stringify([{ date: 'soon', value: 1 }])).issue, 'BAD_DIVIDEND');
  assert.equal((await Eodhd.fetchDividends('KO', { key: 'k', fetchImpl: reply([{ date: '2026-08-01', value: 0.5 }]) })).divs.length, 1);
  assert.equal((await Eodhd.fetchDividends('KO', { key: 'k', fetchImpl: async () => ({ ok: false, status: 500 }) })).issue, 'DIV_HTTP_500');
  const S = await import('../src/shadow.js'), db = new DatabaseSync(':memory:'); S.init(db);
  const r = await S.refreshDividends(db, ['KO', 'PEP'], { eodhdKey: 'k', eodhdFetch: async u => u.includes('/KO.') ? { ok: true, status: 200, text: async () => JSON.stringify([{ date: '2026-08-01', value: 0.5 }]) } : { ok: false, status: 500 } });
  assert.equal(r.failed, 1); assert.equal(db.prepare('select count(*) n from shadow_dividends').get().n, 1, 'a share that fails keeps what it had');
});
