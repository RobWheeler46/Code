import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { T212Demo, Executor } from '../src/broker.js';
import { Lifecycle } from '../src/lifecycle.js';
import { createFixture } from '../src/broker-fixture.js';

function rig() {
  const fx = createFixture(); let t = 1_000_000;
  const ex = new Executor({ db: new DatabaseSync(':memory:'), adapter: new T212Demo({ key: 'K', secret: 'S', fetchImpl: fx.fetchImpl }),
    capabilities: new Set(['LIMIT:VOD_EQ', 'STOP:VOD_EQ']), now: () => t, sleep: async ms => { t += ms; } });
  return { ...fx, ex, lc: new Lifecycle(ex), tick: ms => { t += ms; } };
}
const entry = (o = {}) => ({ key: 'e1', ticker: 'VOD_EQ', quantity: 10, price: 72, stopPrice: 65, ...o });
const stops = r => r.st.orders.filter(o => o.type === 'STOP');

test('entry needs a sane stop and cash the broker confirms, else nothing is sent', async () => {
  const r = rig();
  assert.equal((await r.lc.enter(entry({ stopPrice: 80 }))).reason, 'BAD_STOP');
  assert.equal((await r.lc.enter(entry({ quantity: 20 }))).reason, 'CASH_UNVERIFIED_OR_SHORT'); // 1440 > 1000
  assert.equal(r.st.posts, 0);
  assert.equal((await r.lc.enter(entry())).state, 'ACCEPTED');
});

test('a full fill gets a stop for exactly the filled shares, and positions agree', async () => {
  const r = rig(); await r.lc.enter(entry()); r.st.fill(1000);
  const s = await r.lc.sync();
  assert.deepEqual([s.ok, s.positionsOk, s.unprotected], [true, true, 0]);
  assert.equal(stops(r).length, 1); assert.equal(stops(r)[0].quantity, -10); assert.equal(stops(r)[0].stopPrice, 65);
  assert.equal(r.ex.halted(), null);
});

test('partial fills: the stop is replaced as fills grow, never two live stops, no halt', async () => {
  const r = rig(); await r.lc.enter(entry()); r.st.fill(1000, 4);
  await r.lc.sync(); assert.equal(stops(r)[0].quantity, -4);
  r.st.fill(1000, 6); // entry now fully filled
  await r.lc.sync(); // asks the broker to cancel the old stop
  assert.equal(r.ex.halted(), null);
  const s = await r.lc.sync(); // sees it cancelled, places the 10 share stop
  assert.deepEqual(stops(r).map(o => o.quantity), [-10]); assert.equal(s.unprotected, 0); assert.equal(r.ex.halted(), null);
});

test('a rejected stop halts entries, is retried with a fresh key, and the owner can resume once covered', async () => {
  const r = rig(); await r.lc.enter(entry()); r.st.fill(1000);
  r.st.faults.push('400');
  assert.equal((await r.lc.sync()).unprotected, 1); assert.equal(r.ex.halted(), 'UNPROTECTED_POSITION');
  assert.equal((await r.lc.enter(entry({ key: 'e2' }))).reason, 'HALTED');
  assert.equal(await r.lc.clearHalt(), false); // still uncovered
  await r.lc.sync(); // protective stop is allowed while halted
  assert.equal(stops(r).length, 1);
  assert.equal(r.ex.halted(), 'UNPROTECTED_POSITION'); // the system never clears its own halt
  assert.equal(await r.lc.clearHalt(), true); assert.equal(r.ex.halted(), null);
});

test('an unknown stop outcome blocks the ticker and leaves the halt in place', async () => {
  const r = rig(); await r.lc.enter(entry()); r.st.fill(1000);
  r.st.faults.push('timeout-before-accept');
  await r.lc.sync();
  assert.equal(r.ex.get('stop:e1:10:0').state, 'UNKNOWN'); assert.equal(r.ex.halted(), 'UNPROTECTED_POSITION');
  const posts = r.st.posts; await r.lc.sync(); assert.equal(r.st.posts, posts); // no blind re-POST
});

test('when the stop fills the position is closed and nothing is flagged', async () => {
  const r = rig(); await r.lc.enter(entry()); r.st.fill(1000); await r.lc.sync();
  r.st.fill(stops(r)[0].id);
  const s = await r.lc.sync();
  assert.deepEqual([s.positionsOk, s.unprotected], [true, 0]); assert.equal(r.ex.halted(), null); assert.deepEqual(r.st.pos.VOD_EQ, 0);
});

test('a position we did not create halts trading', async () => {
  const r = rig(); r.st.pos.AAPL_US_EQ = 3; // bought by hand in the app
  const heard = []; r.ex.onHalt = (reason, detail) => heard.push([reason, detail]);
  assert.equal((await r.lc.sync()).positionsOk, false); assert.equal(r.ex.halted(), 'POSITION_MISMATCH');
  assert.equal(r.ex.haltDetail(), 'AAPL_US_EQ: the broker holds 3, our records say 0', 'the halt says which share and what each side thinks'); assert.equal(heard.length, 1);
  assert.equal(await r.lc.clearHalt(), false);
  r.st.pos.AAPL_US_EQ = 0; assert.equal(await r.lc.clearHalt(), true); assert.equal(r.ex.haltDetail(), null, 'clearing the halt clears the detail');
});

const held = async (r, q = 10) => { await r.lc.enter(entry({ quantity: q })); r.st.fill(1000); await r.lc.sync(); }; // filled and protected
const sells = r => r.st.orders.filter(o => o.side === 'SELL' && o.type === 'LIMIT');

test('exit: stop is cancelled first, then the sell, and the stop is not placed again', async () => {
  const r = rig(); await held(r);
  assert.equal(r.lc.exit({ entry: 'e1', price: 70 }).state, 'REQUESTED');
  await r.lc.sync(); assert.equal(stops(r).length, 0); assert.equal(sells(r).length, 0); // cancel requested, sell waits for the read
  assert.equal(r.ex.halted(), null);
  await r.lc.sync(); assert.equal(sells(r).length, 1); assert.equal(sells(r)[0].quantity, -10);
  r.st.fill(sells(r)[0].id);
  const s = await r.lc.sync();
  assert.deepEqual([s.positionsOk, s.unprotected], [true, 0]); assert.equal(r.lc.exitState('e1'), 'DONE');
  assert.equal(stops(r).length, 0); assert.equal(r.ex.halted(), null); assert.equal(r.st.pos.VOD_EQ, 0);
});

test('exit: a refused sell puts the stop straight back', async () => {
  const r = rig(); await held(r); r.lc.exit({ entry: 'e1', price: 70 });
  await r.lc.sync(); r.st.faults.push('400');
  await r.lc.sync();
  assert.equal(r.lc.exitState('e1'), 'FAILED'); assert.deepEqual(stops(r).map(o => o.quantity), [-10]); assert.equal(r.ex.halted(), null);
});

test('exit: a sell that part fills then expires leaves a stop for the remainder', async () => {
  const r = rig(); await held(r); r.lc.exit({ entry: 'e1', price: 70 });
  await r.lc.sync(); await r.lc.sync();
  r.st.fill(sells(r)[0].id, 4); await r.ex.a.cancel(sells(r)[0].id);
  const s = await r.lc.sync();
  assert.equal(r.lc.exitState('e1'), 'FAILED'); assert.deepEqual(stops(r).map(o => o.quantity), [-6]); assert.equal(s.unprotected, 0);
  assert.equal(r.ex.halted(), null); assert.equal(s.positionsOk, true);
});

test('exit is refused when nothing is held, and a second request while one is running changes nothing', async () => {
  const r = rig(); await r.lc.enter(entry());
  assert.equal(r.lc.exit({ entry: 'e1', price: 70 }).reason, 'NOTHING_HELD'); // not filled yet
  r.st.fill(1000); await r.lc.sync();
  assert.equal(r.lc.exit({ entry: 'e1', price: 70 }).state, 'REQUESTED'); assert.equal(r.lc.exit({ entry: 'e1', price: 60 }).state, 'REQUESTED');
  assert.equal(r.ex.db.prepare('select price from lc_exit').get().price, '70');
});

test('exit timeout: a request that never got to selling restores the stop', async () => {
  const r = rig(); await held(r); r.lc.exit({ entry: 'e1', price: 70 });
  await r.lc.sync(); assert.equal(stops(r).length, 0);
  r.tick(200_000); await r.lc.sync();
  assert.equal(r.lc.exitState('e1'), 'FAILED'); assert.deepEqual(stops(r).map(o => o.quantity), [-10]); assert.equal(r.ex.halted(), null);
});

test('exit timeout: a sell that does not fill is cancelled and the stop comes back', async () => {
  const r = rig(); await held(r); r.lc.exit({ entry: 'e1', price: 70 });
  await r.lc.sync(); await r.lc.sync(); assert.equal(sells(r).length, 1);
  r.tick(200_000); await r.lc.sync(); assert.equal(sells(r).length, 0); // cancelled
  await r.lc.sync();
  assert.equal(r.lc.exitState('e1'), 'FAILED'); assert.deepEqual(stops(r).map(o => o.quantity), [-10]); assert.equal(r.ex.halted(), null);
});

test('no entry is placed for a share whose stop is not certified, so a fill can never be left without protection', async () => {
  const fx = createFixture(); let t = 1_000_000;
  const ex = new Executor({ db: new DatabaseSync(':memory:'), adapter: new T212Demo({ key: 'K', secret: 'S', fetchImpl: fx.fetchImpl }), capabilities: new Set(['LIMIT:VOD_EQ']), now: () => t, sleep: async ms => { t += ms; } });
  const lc = new Lifecycle(ex), r = await lc.enter({ key: 'e1', ticker: 'VOD_EQ', quantity: 1, price: 72, stopPrice: 65 });
  assert.deepEqual([r.state, r.reason], ['BLOCKED', 'NOT_CERTIFIED']); assert.equal(fx.st.posts, 0); assert.equal(fx.st.seen.length, 0, 'not even the cash check was sent');
});

test('a failed exit is retried once, lower, then left for the owner, who is told by the Today list and a phone alert', async () => {
  const { watch } = await import('../src/alerts.js');
  const r = rig(); await held(r); r.lc.exit({ entry: 'e1', price: 70 });
  await r.lc.sync(); await r.lc.sync(); r.tick(200_000); await r.lc.sync(); await r.lc.sync();
  assert.equal(r.lc.exitState('e1'), 'FAILED'); assert.deepEqual(r.lc.failedExits().map(x => [x.entry, x.tries]), [['e1', 1]]);
  const first = r.lc.retryFailedExits(); assert.deepEqual(first.map(x => x.price), [67.9], 'a second try asks 3 percent lower'); assert.equal(r.lc.exitState('e1'), 'REQUESTED');
  await r.lc.sync(); await r.lc.sync(); assert.equal(r.lc.exitState('e1'), 'SELLING'); assert.equal(sells(r).length, 1);
  r.tick(200_000); await r.lc.sync(); await r.lc.sync();
  assert.equal(r.lc.exitState('e1'), 'FAILED'); assert.deepEqual(r.lc.failedExits().map(x => x.tries), [2]);
  assert.deepEqual(r.lc.retryFailedExits(), [], 'no third try: after two the owner decides'); assert.deepEqual(stops(r).map(o => o.quantity), [-10], 'the stop is back meanwhile');
  const sent = []; await watch({ send: async a => { sent.push(a); return { sent: true }; } }, { failedExits: r.lc.failedExits().filter(x => x.tries >= 2) });
  assert.equal(sent.length, 1); assert.match(sent[0].message, /failed 2 times.*stop is back/); assert.equal(sent[0].priority, 5);
  await watch({ send: async a => { sent.push(a); return { sent: true }; } }, { failedExits: [] }); assert.equal(sent.length, 1, 'nothing to say once the share is sold');
});

test('a filled sell is booked as shares sold, not as more shares held (the real broker reports it as a negative quantity), and an old negative row is repaired', async () => {
  const r = rig(); await held(r); r.lc.exit({ entry: 'e1', price: 70 }); await r.lc.sync(); await r.lc.sync();
  const sell = sells(r)[0]; assert.equal(sell.quantity, -10); r.st.fill(sell.id); assert.equal(sell.filledQuantity, -10, 'the test broker reports a filled sell as negative, like the real one');
  const s = await r.lc.sync(); assert.equal(r.lc.exitState('e1'), 'DONE'); assert.deepEqual([s.positionsOk, s.unprotected], [true, 0]); assert.equal(r.ex.halted(), null);
  assert.deepEqual(r.ex.db.prepare("select filled from lc_fill where key like 'exit:%'").all().map(x => +x.filled), [10]); assert.deepEqual(r.lc.unprotectedOrHeld(), []);
  r.ex.db.prepare("update lc_fill set filled='-10' where key like 'exit:%'").run(); new Lifecycle(r.ex);
  assert.deepEqual(r.ex.db.prepare("select filled from lc_fill where key like 'exit:%'").all().map(x => +x.filled), [10], 'a negative row left by the old code becomes positive');
});

test('a sell that fills within a second of being placed is not a position mismatch: the position check looks again with fresh orders before it halts', async () => {
  const r = rig(); await held(r); const place = r.ex.a.placeLimit.bind(r.ex.a);
  r.ex.a.placeLimit = async b => { const res = await place(b); const o = r.st.orders.find(x => x.id === res.json?.id); if (o && o.side === 'SELL') r.st.fill(o.id); return res; }; // the broker fills a marketable sell at once, like the real one did
  r.lc.exit({ entry: 'e1', price: 70 });
  for (let i = 0; i < 4; i++) await r.lc.sync();
  assert.equal(r.ex.halted(), null, 'no false halt'); assert.equal(r.lc.exitState('e1'), 'DONE'); assert.equal(r.st.pos.VOD_EQ, 0); assert.deepEqual(r.lc.unprotectedOrHeld(), []);
  const genuine = rig(); await held(genuine); genuine.st.pos.VOD_EQ = 3; await genuine.lc.sync(); assert.equal(genuine.ex.halted(), 'POSITION_MISMATCH', 'a real difference still halts');
});

test('a buy that shows in the positions before its fill reaches the order list is given a short grace period, not an instant halt; past it, or unexplained, it still halts', async () => {
  const r = rig(); const { GRACE_MS } = await import('../src/lifecycle.js');
  assert.equal((await r.lc.enter(entry())).state, 'ACCEPTED');
  r.st.pos.VOD_EQ = 10; // the broker already shows the 10 shares, but the order still says waiting (seen at the US open, 2 December)
  assert.equal((await r.lc.checkPositions()).ok, true); assert.equal(r.ex.halted(), null, 'our own live buy explains it');
  r.tick(GRACE_MS + 1); assert.equal((await r.lc.checkPositions()).ok, false); assert.equal(r.ex.halted(), 'POSITION_MISMATCH', 'still unexplained after the grace period');
  const u = rig(); u.st.pos.VOD_EQ = 3; // no order of ours explains it: halt at once
  assert.equal((await u.lc.checkPositions()).ok, false); assert.equal(u.ex.halted(), 'POSITION_MISMATCH');
  const v = rig(); assert.equal((await v.lc.enter(entry())).state, 'ACCEPTED'); v.st.pos.VOD_EQ = 25; // more than the order could explain
  assert.equal((await v.lc.checkPositions()).ok, false);
});
