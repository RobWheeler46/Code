import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { T212Demo, Executor } from '../src/broker.js';
import { Lifecycle } from '../src/lifecycle.js';
import { createFixture } from '../src/broker-fixture.js';
import * as Shadow from '../src/shadow.js';
import { nyParts, atOpen, compareFill, summarise, report } from '../src/feedcheck.js';

test('New York time is right in winter and summer, so the open is found all year', () => {
  assert.deepEqual(nyParts('2026-11-02T14:30:00Z'), { date: '2026-11-02', minutes: 570 }); // winter: 09:30
  assert.deepEqual(nyParts('2026-07-01T13:30:00Z'), { date: '2026-07-01', minutes: 570 }); // summer: 09:30
  assert.equal(nyParts('2026-11-03T01:00:00Z').date, '2026-11-02'); // late evening UTC is still the day before in New York
  assert.equal(atOpen('2026-11-02T14:35:00Z'), true); assert.equal(atOpen('2026-11-02T14:45:00Z'), false); assert.equal(atOpen('2026-11-02T14:29:00Z'), false);
  assert.equal(atOpen('2026-07-01T14:35:00Z'), false); // an hour after the summer open
  assert.equal(atOpen('2026-11-02T00:10:00Z'), false); // midnight New York hour edge cases do not wrap around
});

const bar = { o: 100, h: 104, l: 98, c: 103 };
test('one fill against one bar: inside the range, outside it, at the open, and not yet comparable', () => {
  const f = (price, at) => ({ key: 'k', symbol: 'AAPL', side: 'BUY', type: 'LIMIT', price, qty: 1, at });
  const open = compareFill(f(100.4, '2026-11-02T14:31:00Z'), bar);
  assert.deepEqual([open.status, open.inRange, open.atOpen, open.date], ['compared', true, true, '2026-11-02']); assert.ok(Math.abs(open.openDiffPct - 0.4) < 1e-9);
  const mid = compareFill(f(101, '2026-11-02T17:00:00Z'), bar); assert.deepEqual([mid.inRange, mid.atOpen, mid.openDiffPct], [true, false, null]); // not at the open: only the range is checked
  assert.equal(compareFill(f(106, '2026-11-02T17:00:00Z'), bar).inRange, false); // above the day's high
  assert.equal(compareFill(f(104.1, '2026-11-02T17:00:00Z'), bar).inRange, true); // inside the 0.2 percent tolerance
  assert.equal(compareFill(f(97, '2026-11-02T17:00:00Z'), bar).inRange, false);
  const pend = compareFill(f(100, '2026-11-02T14:31:00Z'), null); assert.deepEqual([pend.status, pend.inRange, pend.openDiffPct], ['pending', null, null]); // the feed's bar arrives next morning
});

test('the summary counts what was compared and measures the gap at the open', () => {
  const fl = (price, at) => compareFill({ key: 'k', symbol: 'AAPL', side: 'BUY', type: 'LIMIT', price, qty: 1, at }, bar);
  const s = summarise([fl(100.4, '2026-11-02T14:31:00Z'), fl(99.8, '2026-11-02T14:32:00Z'), fl(101, '2026-11-02T17:00:00Z'), fl(110, '2026-11-02T18:00:00Z'), compareFill({ price: 1, at: '2026-11-03T14:31:00Z' }, null)]);
  assert.deepEqual([s.fills, s.compared, s.pending, s.outOfRange, s.atOpenCount], [5, 4, 1, 1, 2]);
  assert.ok(Math.abs(s.meanAbsOpenDiffPct - 0.3) < 1e-9); assert.ok(Math.abs(s.meanOpenDiffPct - 0.1) < 1e-9); assert.ok(Math.abs(s.worstOpenDiffPct - 0.4) < 1e-9);
  assert.deepEqual(summarise([]), { fills: 0, compared: 0, pending: 0, outOfRange: 0, atOpenCount: 0, meanAbsOpenDiffPct: null, meanOpenDiffPct: null, worstOpenDiffPct: null });
});

function rig() {
  const fx = createFixture(), db = new DatabaseSync(':memory:'); let t = Date.parse('2026-11-02T14:00:00Z'); Shadow.init(db); fx.st.cash = 5000;
  const ex = new Executor({ db, adapter: new T212Demo({ key: 'K', secret: 'S', fetchImpl: fx.fetchImpl }), capabilities: new Set(['LIMIT:AAPL_US_EQ', 'STOP:AAPL_US_EQ', 'LIMIT:FB_US_EQ', 'STOP:FB_US_EQ']), now: () => t, sleep: async ms => { t += ms; } });
  return { ...fx, db, lc: new Lifecycle(ex) };
}
const putBar = (db, symbol, date, o, h, l, c) => db.prepare('insert into shadow_bars values(?,?,?,?,?,?,?)').run(symbol, date, o, h, l, c, 1e6);

test('real practice fills are kept with their price and time, and compared with the stored bars', async () => {
  const r = rig();
  await r.lc.enter({ key: 'e1', ticker: 'AAPL_US_EQ', quantity: 2, price: 202, stopPrice: 190 }); r.st.fillAt = '2026-11-02T14:31:20Z'; r.st.fill(r.st.orders[0].id);
  await r.lc.enter({ key: 'e2', ticker: 'FB_US_EQ', quantity: 1, price: 600, stopPrice: 560 }); r.st.fillAt = '2026-11-02T17:10:00Z'; r.st.fill(r.st.orders.find(o => o.ticker === 'FB_US_EQ').id);
  await r.lc.sync();
  const px = Object.fromEntries(r.db.prepare('select key, price, at, qty from lc_fillpx').all().map(x => [x.key, x]));
  assert.deepEqual([px.e1.price, px.e1.qty, px.e1.at], [202, 2, '2026-11-02T14:31:20Z']); assert.equal(px.e2.price, 600);
  assert.equal(r.db.prepare("select count(*) n from lc_fillpx where key like 'stop%'").get().n, 0); // the stop is resting, not filled: nothing to record

  let rep = report(r.db); assert.deepEqual([rep.summary.fills, rep.summary.pending], [2, 2]); // the feed has no bars yet
  putBar(r.db, 'AAPL', '2026-11-02', 201.6, 205, 200.5, 204); putBar(r.db, 'META', '2026-11-02', 598, 610, 595, 605);
  rep = report(r.db); const by = Object.fromEntries(rep.rows.map(x => [x.symbol, x]));
  assert.deepEqual([rep.summary.compared, rep.summary.outOfRange, rep.summary.atOpenCount], [2, 0, 1]); // Facebook ticker maps to META's bars
  assert.ok(Math.abs(by.AAPL.openDiffPct - (202 / 201.6 - 1) * 100) < 1e-9); assert.equal(by.META.atOpen, false); assert.equal(by.META.inRange, true);
  putBar(r.db, 'AAPL', '2026-11-03', 1, 2, 1, 2); assert.equal(report(r.db).summary.compared, 2); // an unrelated day changes nothing
});

test('an empty system reports nothing rather than failing', () => {
  const db = new DatabaseSync(':memory:'); assert.deepEqual(report(db), { summary: summarise([]), rows: [] });
});
