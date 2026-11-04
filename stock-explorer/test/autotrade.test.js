import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { T212Demo, Executor } from '../src/broker.js';
import { Lifecycle } from '../src/lifecycle.js';
import { createFixture } from '../src/broker-fixture.js';
import * as Shadow from '../src/shadow.js';
import { AutoTrader, due } from '../src/autotrade.js';

const CERTIFIED = ['AAPL', 'MSFT', 'XOM'].flatMap(s => [`LIMIT:${s}_US_EQ`, `STOP:${s}_US_EQ`]); // NVDA is deliberately missing
function rig({ certified = CERTIFIED, enabled = true, ...opts } = {}) {
  const fx = createFixture(), db = new DatabaseSync(':memory:'); let t = Date.parse('2026-11-02T13:30:00Z'); Shadow.init(db);
  const ex = new Executor({ db, adapter: new T212Demo({ key: 'K', secret: 'S', fetchImpl: fx.fetchImpl }), capabilities: new Set(certified), now: () => t, sleep: async ms => { t += ms; } });
  const lc = new Lifecycle(ex), auto = new AutoTrader({ db, lc, now: () => t, ...opts });
  if (enabled) auto.setEnabled(true);
  return { ...fx, db, ex, lc, auto, set: x => { t = Date.parse(x); } };
}
// A paper run as the shadow engine leaves it: decisions made at the 2026-10-30 close, waiting for the next open.
const paper = (r, orders, extra = {}) => r.db.prepare('insert or replace into shadow_state values(1,?)').run(JSON.stringify({ nav: [{ date: '2026-10-30' }], orders, positions: {}, latest: { rows: [{ symbol: 'AAPL', price: 200 }, { symbol: 'XOM', price: 100 }] }, ...extra }));
const buy = (symbol, qty = 1, limit = 202, stop = 190, o = {}) => ({ state: 'PENDING', side: 'BUY', date: '2026-10-30', symbol, qty, limit, stop, notional: qty * limit * 79, ...o });
const sell = (symbol, reason = 'EDGE_LOST') => ({ state: 'PENDING', side: 'SELL', date: '2026-10-30', symbol, reason });

test('it does nothing unless switched on, and nothing while halted, unknown, stale or without a paper run', async () => {
  const off = rig({ enabled: false }); paper(off, [buy('AAPL')]);
  assert.deepEqual(await off.auto.placeNew(), { skipped: 'OFF' }); assert.equal(off.st.posts, 0);
  const r = rig(); assert.deepEqual(await r.auto.placeNew(), { skipped: 'NO_PAPER_RUN' });
  paper(r, [buy('AAPL')]); r.ex.halt('POSITION_MISMATCH'); assert.deepEqual(await r.auto.placeNew(), { skipped: 'HALTED_POSITION_MISMATCH' }); assert.equal(r.st.posts, 0);
  r.db.prepare("delete from broker_flags").run(); r.set('2026-11-09T13:30:00Z'); assert.deepEqual(await r.auto.placeNew(), { skipped: 'STALE_PAPER_DATA' }); // paper data is 10 days old
  r.set('2026-11-02T13:30:00Z'); r.db.prepare("insert into intents(key,ticker,side,type,qty,price,state,created) values('u','AAPL_US_EQ','BUY','LIMIT','1','1','UNKNOWN',1)").run();
  assert.deepEqual(await r.auto.placeNew(), { skipped: 'UNKNOWN_ORDER' }); assert.equal(r.st.posts, 0);
});

test('a decision becomes one practice buy with its stop price saved, and repeating changes nothing', async () => {
  const r = rig(); paper(r, [buy('AAPL', 1, 202, 190)]);
  const a = await r.auto.placeNew(); assert.equal(a.placed, 1); assert.equal(r.st.posts, 1);
  const o = r.st.orders[0]; assert.deepEqual([o.ticker, o.type, o.side, o.quantity, o.limitPrice, o.timeInForce], ['AAPL_US_EQ', 'LIMIT', 'BUY', 1, 202, 'DAY']);
  assert.equal(r.db.prepare("select stop from lc_protect where entry='auto:2026-10-30:AAPL'").get().stop, '190');
  await r.auto.placeNew(); await r.auto.placeNew(); assert.equal(r.st.posts, 1); // each decision is acted on once
  assert.equal(r.db.prepare("select count(*) n from auto_log where kind='BUY'").get().n, 1);
});

test('only certified instruments, only within the size and daily limits', async () => {
  const r = rig({ maxOrderGbp: 200, maxNewPerDay: 2 });
  paper(r, [buy('NVDA'), buy('AMD'), buy('AAPL', 1, 202, 190, { notional: 25000 }), buy('MSFT'), buy('XOM')]); // the two uncertified shares come first, so the daily limit is not what stops them
  await r.auto.placeNew();
  const done = Object.fromEntries(r.db.prepare('select key, outcome from auto_done').all().map(x => [x.key.split(':')[2], x.outcome]));
  assert.equal(done.NVDA, 'BLOCKED_NOT_CERTIFIED'); assert.equal(done.AMD, 'BLOCKED_NOT_CERTIFIED'); // never certified: no request sent
  assert.equal(done.AAPL, 'SKIPPED_OVER_CAP'); // £250 against a £200 cap
  assert.deepEqual([done.MSFT, done.XOM], ['ACCEPTED', 'ACCEPTED']); assert.equal(r.st.posts, 2);
  const third = rig({ maxNewPerDay: 1 }); paper(third, [buy('MSFT'), buy('XOM')]); await third.auto.placeNew();
  assert.equal(third.st.posts, 1); assert.equal(third.db.prepare("select outcome from auto_done where key like '%XOM'").get().outcome, 'SKIPPED_DAILY_LIMIT');
});

test('temporary blocks are retried on a later pass, not recorded as finished', async () => {
  const r = rig(); paper(r, [buy('AAPL')]); r.st.cash = 1; // the broker says there is not enough cash
  await r.auto.placeNew(); assert.equal(r.st.posts, 0); assert.equal(r.db.prepare('select count(*) n from auto_done').get().n, 0);
  r.st.cash = 1000; await r.auto.placeNew(); assert.equal(r.st.posts, 1);
});

test('after the fill the protection pass places the stop, even while new orders are switched off', async () => {
  const r = rig(); paper(r, [buy('AAPL', 1)]); await r.auto.placeNew(); r.st.fill(r.st.orders[0].id);
  r.auto.setEnabled(false); const s = await r.auto.cycle();
  assert.deepEqual([s.ok, s.unprotected, s.positionsOk], [true, 0, true]);
  const stop = r.st.orders.find(o => o.type === 'STOP'); assert.deepEqual([stop.quantity, stop.stopPrice], [-1, 190]);
  assert.equal(r.auto.status().compare.find(x => x.symbol === 'AAPL').practice, 1);
});

test('a paper exit decision closes the practice position; one the practice account never held is skipped', async () => {
  const r = rig(); paper(r, [buy('AAPL', 1)]); await r.auto.placeNew(); r.st.fill(r.st.orders[0].id); await r.auto.cycle();
  paper(r, [sell('AAPL'), sell('XOM')]); await r.auto.placeNew();
  assert.equal(r.lc.exitState('auto:2026-10-30:AAPL'), 'REQUESTED');
  assert.equal(r.db.prepare("select outcome from auto_done where key='auto-exit:2026-10-30:XOM'").get().outcome, 'NOTHING_HELD');
  await r.auto.cycle(); await r.auto.cycle(); // cancel the stop, then sell
  const sellOrder = r.st.orders.find(o => o.side === 'SELL' && o.type === 'LIMIT'); assert.deepEqual([sellOrder.quantity, sellOrder.limitPrice], [-1, 194]); // 3 percent under the 200 close
  r.st.fill(sellOrder.id); const s = await r.auto.cycle();
  assert.deepEqual([s.positionsOk, s.unprotected], [true, 0]); assert.equal(r.lc.exitState('auto:2026-10-30:AAPL'), 'DONE');
});

test('decisions older than the latest paper session are never acted on', async () => {
  const r = rig(); paper(r, [buy('AAPL', 1, 202, 190, { date: '2026-10-29' })]); await r.auto.placeNew(); assert.equal(r.st.posts, 0);
});

test('schedule: orders go out just before the US open on weekdays; protection runs often while it is open and hourly otherwise', () => {
  const at = s => Date.parse(s + 'Z');
  assert.equal(due(at('2026-11-02T13:05:00')).place, true); assert.equal(due(at('2026-11-02T12:59:00')).place, false); assert.equal(due(at('2026-11-02T14:26:00')).place, false);
  assert.equal(due(at('2026-11-01T13:30:00')).place, false); assert.equal(due(at('2026-10-31T13:30:00')).place, false); // Sunday and Saturday
  assert.equal(due(at('2026-11-02T13:05:00'), { place: at('2026-11-02T13:03:00') }).place, false); // tried 2 minutes ago
  assert.equal(due(at('2026-11-02T13:08:00'), { place: at('2026-11-02T13:03:00') }).place, true);
  assert.equal(due(at('2026-11-02T15:00:00'), { sync: at('2026-11-02T14:56:00') }).sync, false); assert.equal(due(at('2026-11-02T15:00:00'), { sync: at('2026-11-02T14:54:00') }).sync, true);
  assert.equal(due(at('2026-11-02T03:00:00'), { sync: at('2026-11-02T02:30:00') }).sync, false); assert.equal(due(at('2026-11-02T03:00:00'), { sync: at('2026-11-02T01:50:00') }).sync, true); // hourly when closed
  assert.equal(due(at('2026-11-02T03:00:00')).sync, true); // never ran: due
});

test('the protection pass records fills and stops in the log, which is what the phone alerts read', async () => {
  const r = rig(); paper(r, [buy('AAPL', 1)]); await r.auto.placeNew(); r.st.fill(r.st.orders[0].id); await r.auto.cycle();
  const kinds = r.db.prepare("select kind, detail from auto_log where kind in ('FILLED','STOP_PLACED') order by id").all();
  assert.deepEqual(kinds.map(k => k.kind), ['FILLED', 'STOP_PLACED']); assert.equal(kinds[0].detail, 'bought 1 AAPL'); assert.equal(kinds[1].detail, 'stop for 1 AAPL');
  await r.auto.cycle(); assert.equal(r.db.prepare("select count(*) n from auto_log where kind in ('FILLED','STOP_PLACED')").get().n, 2); // a quiet pass adds nothing
  r.st.fill(r.st.orders.find(o => o.type === 'STOP').id); await r.auto.cycle();
  assert.equal(r.db.prepare("select detail from auto_log where kind='FILLED' order by id desc").get().detail, 'sold 1 AAPL (stop hit)');
});

import { nextPlaceWindow } from '../src/autotrade.js';
test('the next order window: today if it has not closed, otherwise the next weekday', () => {
  const t = s => Date.parse(s + 'Z'), at = s => nextPlaceWindow(t(s));
  assert.deepEqual(at('2026-11-02T10:00:00'), { at: '2026-11-02T13:00:00.000Z', open: false }); // Monday morning: opens at 13:00
  assert.deepEqual(at('2026-11-02T13:30:00'), { at: '2026-11-02T13:30:00.000Z', open: true }); // open now
  assert.deepEqual(at('2026-11-02T15:00:00'), { at: '2026-11-03T13:00:00.000Z', open: false }); // closed for today
  assert.deepEqual(at('2026-11-06T15:00:00'), { at: '2026-11-09T13:00:00.000Z', open: false }); // Friday evening: Monday
  assert.deepEqual(at('2026-11-07T09:00:00'), { at: '2026-11-09T13:00:00.000Z', open: false }); // Saturday
  assert.deepEqual(at('2026-11-08T23:00:00'), { at: '2026-11-09T13:00:00.000Z', open: false }); // Sunday night
});

test('the market window: open on a weekday afternoon UTC, shut at night and at weekends', async () => {
  const { marketOpen } = await import('../src/autotrade.js');
  assert.equal(marketOpen(Date.parse('2026-11-02T15:00:00Z')), true); assert.equal(marketOpen(Date.parse('2026-11-02T22:00:00Z')), false);
  assert.equal(marketOpen(Date.parse('2026-11-02T08:00:00Z')), false); assert.equal(marketOpen(Date.parse('2026-11-07T15:00:00Z')), false);
});
