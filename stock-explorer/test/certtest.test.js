import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { T212Demo, Executor } from '../src/broker.js';
import { Lifecycle } from '../src/lifecycle.js';
import { createFixture } from '../src/broker-fixture.js';
import { CertTest } from '../src/certtest.js';

// A practice broker with NOTHING certified, so the test can only trade if it grants itself the permission for its one share and takes it away again.
function rig({ quote = { ok: true, price: 70, ageSec: 300 }, open = true, allowed = ['VOD_EQ'] } = {}) {
  const fx = createFixture(); let t = Date.parse('2026-11-03T15:00:00Z');
  const ex = new Executor({ db: new DatabaseSync(':memory:'), adapter: new T212Demo({ key: 'K', secret: 'S', fetchImpl: fx.fetchImpl }), capabilities: new Set(), now: () => t, sleep: async ms => { t += ms; } });
  const lc = new Lifecycle(ex), env = { open, quote };
  const ct = new CertTest({ db: ex.db, lc, quote: async () => env.quote, now: () => t, allowed, isOpen: () => env.open });
  return { ...fx, ex, lc, ct, env, tick: ms => { t += ms; } };
}
const sellOrders = r => r.st.orders.filter(o => o.side === 'SELL' && o.type === 'LIMIT');
const certified = r => [...r.ex.cap];

test('arming: only the named share, once, and it waits for an open market, a fresh price and a quiet account', async () => {
  const r = rig({ open: false });
  assert.equal(r.ct.arm('AAPL_US_EQ').reason, 'NOT_ALLOWED'); assert.equal(r.ct.state(), 'IDLE');
  assert.equal(r.ct.arm('VOD_EQ').ok, true); assert.equal(r.ct.arm('VOD_EQ').reason, 'ALREADY_ARMED');
  assert.equal((await r.ct.step()).waiting, 'MARKET_CLOSED'); assert.equal(r.st.orders.length, 0);
  r.env.open = true; r.env.quote = { ok: true, price: 70, ageSec: 99999 }; assert.equal((await r.ct.step()).waiting, 'PRICE_NOT_FRESH'); assert.equal(r.st.orders.length, 0);
  r.env.quote = { ok: true, price: 9999, ageSec: 60 }; const big = await r.ct.step(); assert.equal(big.state, 'FAILED'); assert.deepEqual(certified(r), [], 'no permission is left behind'); assert.equal(r.st.orders.length, 0);
  assert.equal(r.ct.arm('VOD_EQ').ok, true); assert.equal(r.ct.cancel().ok, true); assert.equal(r.ct.state(), 'CANCELLED');
});

test('a full pass: buy, the stop for exactly that share, sell, flat; a pass keeps the permission, a failure takes it away', async () => {
  const r = rig(); r.ct.arm('VOD_EQ');
  const a = await r.ct.step(); assert.equal(a.state, 'ENTRY'); assert.equal(r.st.orders.length, 1); assert.ok(certified(r).includes('STOP:VOD_EQ'), 'granted only while it runs');
  assert.equal(r.st.orders[0].limitPrice, 71.4); assert.equal(r.st.orders[0].quantity, 1);
  assert.equal((await r.ct.step()).state, 'ENTRY'); // not filled yet
  r.st.fill(r.st.orders[0].id); await r.ct.step(); // fill seen, the stop goes in
  let s = r.ct.status(); if (s.state === 'ENTRY') { await r.ct.step(); s = r.ct.status(); }
  assert.equal(s.state, 'EXIT'); assert.equal(r.st.orders.filter(o => o.type === 'STOP').length, 1); assert.equal(r.st.orders.find(o => o.type === 'STOP').quantity, -1);
  for (let i = 0; i < 4 && sellOrders(r).length === 0; i++) await r.ct.step();
  assert.equal(sellOrders(r).length, 1); assert.equal(sellOrders(r)[0].limitPrice, 68.6); r.st.fill(sellOrders(r)[0].id);
  const end = await r.ct.step(); assert.equal(end.state, 'PASSED', end.note); assert.equal(r.st.pos.VOD_EQ, 0);
  assert.deepEqual(certified(r).sort(), ['LIMIT:VOD_EQ', 'STOP:VOD_EQ'], 'a pass certifies the share for practice trading'); assert.equal(r.ct.status().certified, 1); assert.equal(r.ct.status().certifyLine, 'LIMIT:VOD_EQ,STOP:VOD_EQ'); assert.ok(r.ct.status().log.length >= 4);
  assert.equal(r.ct.arm('VOD_EQ').ok, true, 'it can be run again later, but only by arming it again');
});

test('a buy that never fills is cancelled after ten minutes and nothing is held', async () => {
  const r = rig(); r.ct.arm('VOD_EQ'); await r.ct.step(); assert.equal(r.ct.state(), 'ENTRY');
  r.tick(11 * 60e3); const end = await r.ct.step(); assert.equal(end.state, 'FAILED'); assert.match(end.note, /did not fill/);
  assert.equal(r.st.orders.length, 0, 'the unfilled buy was cancelled at the broker'); assert.deepEqual(certified(r), []);
});

test('a sell that does not fill is retried lower once, then the test fails with the stop back and the share still held', async () => {
  const r = rig(); r.ct.arm('VOD_EQ'); await r.ct.step(); r.st.fill(r.st.orders[0].id); await r.ct.step(); await r.ct.step();
  for (let i = 0; i < 4 && sellOrders(r).length === 0; i++) await r.ct.step();
  assert.equal(r.ct.state(), 'EXIT'); assert.equal(sellOrders(r).length, 1);
  r.tick(200_000); for (let i = 0; i < 3; i++) await r.ct.step(); // the sell times out, is cancelled, the stop returns, then one retry is requested
  assert.match(r.ct.status().log.map(l => l.text).join('|'), /retried lower at 66\.54/);
  for (let i = 0; i < 4 && sellOrders(r).length === 0; i++) await r.ct.step();
  r.tick(200_000); let end; for (let i = 0; i < 4; i++) { end = await r.ct.step(); if (end.finished) break; }
  assert.equal(end.state, 'FAILED'); assert.match(end.note, /still held/); assert.equal(r.st.orders.filter(o => o.type === 'STOP').length, 1, 'the share is protected again'); assert.deepEqual(certified(r), []);
});

test('a share already held on the practice account is never mixed into the test', async () => {
  const r = rig(); r.ex.cap.add('LIMIT:VOD_EQ'); r.ex.cap.add('STOP:VOD_EQ'); // the share is certified and already held
  await r.lc.enter({ key: 'old', ticker: 'VOD_EQ', quantity: 5, price: 72, stopPrice: 65 }); r.st.fill(1000); await r.lc.sync(); r.ct.arm('VOD_EQ'); const end = await r.ct.step();
  assert.equal(end.state, 'FAILED'); assert.match(end.note, /already held/); assert.equal(r.st.orders.filter(o => o.side === 'BUY').length, 0, 'no second buy is waiting at the broker');
});

test('the practice fill test only starts well after the US open, in New York time, winter or summer, on weekdays', async () => {
  const { usSettled } = await import('../src/certtest.js'), at = s => usSettled(Date.parse(s));
  assert.equal(at('2026-11-04T14:34:00Z'), false, '9:34 in New York: the open was four minutes ago'); assert.equal(at('2026-11-04T15:14:00Z'), false); assert.equal(at('2026-11-04T15:16:00Z'), true);
  assert.equal(at('2026-11-04T20:10:00Z'), true); assert.equal(at('2026-11-04T20:20:00Z'), false, 'too late to finish');
  assert.equal(at('2026-07-01T13:40:00Z'), false, 'summer: the open is an hour earlier in UTC'); assert.equal(at('2026-07-01T14:20:00Z'), true);
  assert.equal(at('2026-11-07T16:00:00Z'), false, 'Saturday');
});

// Plays the broker for the test: fills each buy, then each sell, stepping until the current share's test ends.
async function drive(r) {
  for (let i = 0; i < 16; i++) {
    const res = await r.ct.step();
    const buy = r.st.orders.find(o => o.side === 'BUY'); if (buy) r.st.fill(buy.id);
    const sell = r.st.orders.find(o => o.side === 'SELL' && o.type === 'LIMIT'); if (sell) r.st.fill(sell.id);
    if (res.finished) return res;
  }
  throw new Error('the test did not finish');
}

test('several shares in one go: one arming, each tested in turn and certified when it passes, and the certify line lists every pass', async () => {
  const r = rig({ allowed: ['VOD_EQ', 'BAR_EQ', 'BAZ_EQ'] });
  assert.equal(r.ct.arm(['VOD_EQ', 'BAR_EQ', 'BAZ_EQ', 'NOPE_EQ']).reason, 'NOT_ALLOWED', 'one ineligible share refuses the whole list');
  assert.deepEqual(r.ct.arm(['VOD_EQ', 'BAR_EQ', 'BAZ_EQ']), { ok: true, tickers: ['VOD_EQ', 'BAR_EQ', 'BAZ_EQ'] });
  assert.equal(r.ct.arm(['VOD_EQ']).reason, 'ALREADY_ARMED'); assert.equal(r.ct.status().ticker, 'VOD_EQ');
  const first = await drive(r); assert.deepEqual([first.state, first.ticker, first.next], ['PASSED', 'VOD_EQ', 'BAR_EQ']); assert.equal(r.ct.status().ticker, 'BAR_EQ', 'the next share is armed at once');
  const second = await drive(r); assert.deepEqual([second.state, second.ticker, second.next], ['PASSED', 'BAR_EQ', 'BAZ_EQ']);
  const third = await drive(r); assert.deepEqual([third.state, third.ticker, third.next], ['PASSED', 'BAZ_EQ', null]);
  const s = r.ct.status(); assert.deepEqual(s.queue.map(x => x.status), ['PASSED', 'PASSED', 'PASSED']);
  assert.equal(s.certifyLine, 'LIMIT:VOD_EQ,STOP:VOD_EQ,LIMIT:BAR_EQ,STOP:BAR_EQ,LIMIT:BAZ_EQ,STOP:BAZ_EQ'); assert.equal(r.ex.cap.size, 6, 'each pass is certified for practice trading');
  assert.equal(r.st.pos.VOD_EQ + r.st.pos.BAR_EQ + r.st.pos.BAZ_EQ, 0, 'the account is flat');
});

test('a share whose buy never fills does not stop the queue, but a share left held or a halt does', async () => {
  const r = rig({ allowed: ['VOD_EQ', 'BAR_EQ'] }); r.ct.arm(['VOD_EQ', 'BAR_EQ']); await r.ct.step();
  r.tick(11 * 60e3); const first = await r.ct.step(); assert.deepEqual([first.state, first.next], ['FAILED', 'BAR_EQ'], 'nothing was held, so the next share goes ahead');
  assert.equal((await drive(r)).state, 'PASSED'); assert.deepEqual(r.ct.status().queue.map(x => x.status), ['FAILED', 'PASSED']);
  const b = rig({ allowed: ['VOD_EQ', 'BAR_EQ'] }); b.ct.arm(['VOD_EQ', 'BAR_EQ']); await b.ct.step(); b.st.fill(b.st.orders[0].id); await b.ct.step(); await b.ct.step();
  for (let i = 0; i < 4 && sellOrders(b).length === 0; i++) await b.ct.step();
  b.tick(200_000); for (let i = 0; i < 3; i++) await b.ct.step(); for (let i = 0; i < 4 && sellOrders(b).length === 0; i++) await b.ct.step(); // the first sell times out and one lower retry goes out
  b.tick(200_000); let end; for (let i = 0; i < 4; i++) { end = await b.ct.step(); if (end.finished) break; } // it never fills either: the stop is back, the share is still held
  assert.equal(end.state, 'FAILED'); assert.equal(end.next, null, 'the queue stops while a test share is still held');
  assert.deepEqual(b.ct.status().queue.map(x => x.status), ['FAILED', 'SKIPPED']); assert.match(b.ct.status().queue[1].note, /previous share/);
});

test('cancelling before anything is ordered cancels the whole queue; no more than twenty shares are queued', async () => {
  const names = Array.from({ length: 22 }, (_, i) => 'S' + i + '_EQ'), r = rig({ allowed: names, open: false });
  assert.equal(r.ct.arm(names).tickers.length, 20);
  assert.equal(r.ct.cancel().ok, true); assert.deepEqual(r.ct.status().queue.map(x => x.status), Array(20).fill('CANCELLED'));
});

test('hands-off mode: it queues the next ready shares by itself in the window, remembers passes across a restart, drops a share after two failures, and a cancel pauses it', async () => {
  const r = rig({ allowed: ['VOD_EQ', 'BAR_EQ'] });
  assert.equal(r.ct.autoOn(), true); assert.deepEqual(r.ct.autoArm().tickers, ['VOD_EQ', 'BAR_EQ']); assert.equal(r.ct.autoArm().ok, false, 'not while a test is queued');
  for (const t of ['VOD_EQ', 'BAR_EQ']) { r.ct.save({ state: 'ENTRY', ticker: t }); r.ct.end('FAILED', 'x'); r.ct.db.prepare("update cert_queue set status='QUEUED'").run(); }
  assert.deepEqual(r.ct.eligible(), ['VOD_EQ', 'BAR_EQ'], 'one failure each is not enough'); r.ct.save({ ticker: 'VOD_EQ' }); r.ct.end('FAILED', 'x');
  assert.deepEqual(r.ct.eligible(), ['BAR_EQ'], 'two failures and it is left alone');
  r.ct.save({ ticker: 'BAR_EQ' }); r.ct.end('PASSED', 'ok'); assert.ok(r.ex.cap.has('STOP:BAR_EQ'));
  r.ex.cap.clear(); const again = new (r.ct.constructor)({ db: r.ct.db, lc: r.ct.lc, quote: r.ct.quote, allowed: r.ct.allowed }); assert.ok(r.ex.cap.has('STOP:BAR_EQ') && r.ex.cap.has('LIMIT:BAR_EQ'), 'restored from the database');
  const p = rig({ allowed: ['VOD_EQ'] }); p.ct.arm('VOD_EQ'); p.ct.cancel(); assert.equal(p.ct.autoOn(), false); assert.equal(p.ct.autoArm().ok, false);
});
