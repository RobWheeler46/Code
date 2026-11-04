import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { T212Demo, Executor } from '../src/broker.js';
import { Lifecycle } from '../src/lifecycle.js';
import { createFixture } from '../src/broker-fixture.js';
import * as Shadow from '../src/shadow.js';
import { AutoTrader } from '../src/autotrade.js';
import { stopAll } from '../src/killswitch.js';

const CERT = ['AAPL', 'MSFT', 'XOM'].flatMap(s => [`LIMIT:${s}_US_EQ`, `STOP:${s}_US_EQ`]);
function rig() {
  const fx = createFixture(), db = new DatabaseSync(':memory:'); let t = Date.parse('2026-11-02T13:30:00Z'); Shadow.init(db); fx.st.cash = 5000;
  const ex = new Executor({ db, adapter: new T212Demo({ key: 'K', secret: 'S', fetchImpl: fx.fetchImpl }), capabilities: new Set(CERT), now: () => t, sleep: async ms => { t += ms; } });
  const lc = new Lifecycle(ex), auto = new AutoTrader({ db, lc, now: () => t, maxOrderGbp: 1000 }); auto.setEnabled(true);
  const buy = (symbol, qty = 1) => ({ state: 'PENDING', side: 'BUY', date: '2026-10-30', symbol, qty, limit: 202, stop: 190, notional: qty * 15958 });
  const paper = orders => db.prepare('insert or replace into shadow_state values(1,?)').run(JSON.stringify({ nav: [{ date: '2026-10-30' }], orders, positions: {}, latest: { rows: [] } }));
  return { ...fx, db, ex, lc, auto, paper, buy };
}

test('stop all: automatic orders off, new buying blocked, resting buys cancelled, stops left alone', async () => {
  const r = rig(); r.paper([r.buy('AAPL'), r.buy('MSFT'), r.buy('XOM')]); await r.auto.placeNew();
  assert.equal(r.st.orders.length, 3);
  r.st.fill(r.st.orders.find(o => o.ticker === 'AAPL_US_EQ').id); await r.auto.cycle(); // AAPL filled and protected; MSFT and XOM still resting
  assert.equal(r.st.orders.filter(o => o.type === 'STOP').length, 1);

  const out = await stopAll({ auto: r.auto, lc: r.lc });
  assert.deepEqual([out.autoWasOn, out.halted, out.nothing], [true, true, false]); assert.deepEqual(out.cancelled.sort(), ['MSFT', 'XOM']); assert.deepEqual(out.failed, []);
  assert.equal(r.auto.enabled(), false); assert.equal(r.ex.halted(), 'OWNER_KILL_SWITCH');
  assert.deepEqual(r.st.orders.map(o => o.type), ['STOP']); // only the protective stop remains at the broker
  assert.equal(r.st.history.filter(h => h.order.status === 'CANCELLED').length, 2);
  assert.equal(r.db.prepare("select count(*) n from auto_log where kind='KILL'").get().n, 1);
});

test('after stop all nothing new can be bought by any path, even if automatic orders are switched on again', async () => {
  const r = rig(); await stopAll({ auto: r.auto, lc: r.lc }); r.auto.setEnabled(true); r.paper([r.buy('AAPL')]);
  assert.deepEqual(await r.auto.placeNew(), { skipped: 'HALTED_OWNER_KILL_SWITCH' }); assert.equal(r.st.posts, 0);
  assert.equal((await r.lc.enter({ key: 'manual', ticker: 'AAPL_US_EQ', quantity: 1, price: 202, stopPrice: 190 })).reason, 'HALTED');
  assert.equal(r.st.posts, 0);
});

test('protection keeps working after stop all: a fill that lands afterwards still gets its stop', async () => {
  const r = rig(); r.paper([r.buy('AAPL')]); await r.auto.placeNew();
  const entry = r.st.orders[0]; r.st.fill(entry.id, 1); // fills at the broker while the owner is stopping
  await stopAll({ auto: r.auto, lc: r.lc }); // the cancel finds nothing resting
  const s = await r.auto.cycle();
  assert.deepEqual([s.ok, s.unprotected], [true, 0]); assert.equal(r.st.orders.filter(o => o.type === 'STOP').length, 1); // protective orders are the one thing allowed while halted
});

test('starting again needs the deliberate steps: clear the halt with its checks, then switch automatic orders on', async () => {
  const r = rig(); r.paper([r.buy('AAPL')]); await r.auto.placeNew(); await stopAll({ auto: r.auto, lc: r.lc });
  assert.equal(await r.lc.clearHalt(), true); assert.equal(r.ex.halted(), null); // nothing unknown, broker agrees
  assert.equal(r.auto.enabled(), false, 'clearing the halt does not switch automatic orders back on');
});

test('a cancel that fails is reported, and the halt still stands', async () => {
  const r = rig(); r.paper([r.buy('AAPL'), r.buy('MSFT')]); await r.auto.placeNew();
  r.st.orders.find(o => o.ticker === 'MSFT_US_EQ').id = 999999; // the broker no longer knows that order id as we stored it
  const out = await stopAll({ auto: r.auto, lc: r.lc });
  assert.deepEqual(out.cancelled, ['AAPL']); assert.deepEqual(out.failed, ['MSFT']); assert.equal(r.ex.halted(), 'OWNER_KILL_SWITCH'); assert.equal(r.auto.enabled(), false);
});

test('pressing it twice is harmless, and with no broker it says there is nothing to stop', async () => {
  const r = rig(); r.paper([r.buy('AAPL')]); await r.auto.placeNew();
  assert.deepEqual((await stopAll({ auto: r.auto, lc: r.lc })).cancelled, ['AAPL']);
  const again = await stopAll({ auto: r.auto, lc: r.lc }); assert.deepEqual([again.autoWasOn, again.cancelled, again.halted], [false, [], true]);
  assert.deepEqual(await stopAll({ auto: null, lc: null }), { nothing: true, autoWasOn: false, halted: false, cancelled: [], failed: [] });
  const noAuto = await stopAll({ auto: null, lc: r.lc }); assert.equal(noAuto.halted, true); // a broker connected without automatic orders is still halted
});
