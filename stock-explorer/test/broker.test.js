import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { T212Demo, Executor, DEMO_URL } from '../src/broker.js';
import { createFixture } from '../src/broker-fixture.js';

const CAP = new Set(['LIMIT:MSFT_US_EQ', 'LIMIT:VOD_EQ', 'LIMIT:AAPL_US_EQ', 'STOP:VOD_EQ']);
function rig(opts = {}) {
  const fx = createFixture(), db = opts.db || new DatabaseSync(':memory:'); let t = 1_000_000; const sleeps = [];
  const ex = new Executor({ db, adapter: new T212Demo({ key: 'K', secret: 'S', fetchImpl: fx.fetchImpl }), capabilities: opts.cap ?? CAP, now: () => t, sleep: async ms => { sleeps.push(ms); t += ms; } });
  return { ...fx, db, ex, sleeps };
}
const buy = (o = {}) => ({ key: 'd1:buy', ticker: 'VOD_EQ', side: 'BUY', type: 'LIMIT', quantity: 10, price: 72.5, ...o });

test('only the demo endpoint can ever be configured', () => {
  for (const u of ['https://live.trading212.com/api/v0', 'https://demo.trading212.com/api/v1', 'http://demo.trading212.com/api/v0', 'https://evil.example/api/v0'])
    assert.throws(() => new T212Demo({ key: 'k', secret: 's', baseUrl: u }), /DEMO endpoint/);
  assert.doesNotThrow(() => new T212Demo({ key: 'k', secret: 's', baseUrl: DEMO_URL }));
  assert.throws(() => new T212Demo({ key: '', secret: 's' }), /required/);
});

test('uncertified instruments and order types are blocked with no request sent', async () => {
  const r = rig({ cap: new Set() });
  assert.equal((await r.ex.submit(buy())).reason, 'NOT_CERTIFIED'); assert.equal(r.st.posts, 0);
  const r2 = rig(); assert.equal((await r2.ex.submit(buy({ ticker: 'XYZ_EQ' }))).reason, 'NOT_CERTIFIED'); assert.equal(r2.st.posts, 0);
});

test('happy path: intent is durable before the call, one POST, signed quantity, basic auth', async () => {
  const r = rig(); let during; r.st.pos.VOD_EQ = 4; // the fixture refuses to sell shares that are not owned
  r.st.onRequest = (m) => { if (m === 'POST') during ??= r.ex.get('d1:buy')?.state; };
  const a = await r.ex.submit(buy()), s = await r.ex.submit(buy({ key: 'd1:sell', side: 'SELL', quantity: 4, price: 80 }));
  assert.equal(during, 'SUBMITTING'); assert.equal(a.state, 'ACCEPTED'); assert.ok(a.broker_id >= 1000);
  assert.equal(r.st.orders.find(o => o.id === s.broker_id).quantity, -4);
  assert.equal(r.st.seen[0].auth, 'Basic ' + Buffer.from('K:S').toString('base64'));
  assert.equal(r.st.posts, 2);
});

test('duplicate delivery and concurrent submits make exactly one POST', async () => {
  const r = rig();
  const [a, b] = await Promise.all([r.ex.submit(buy()), r.ex.submit(buy())]);
  await r.ex.submit(buy());
  assert.equal(r.st.posts, 1); assert.equal(a.key, b.key);
});

test('timeout after the broker accepted: UNKNOWN, no second POST, reconcile finds it', async () => {
  const r = rig(); r.st.faults.push('timeout-after-accept');
  const u = await r.ex.submit(buy());
  assert.equal(u.state, 'UNKNOWN'); assert.equal(u.note, 'TIMEOUT');
  assert.equal((await r.ex.submit(buy())).state, 'UNKNOWN'); // same key again: still no POST
  assert.equal((await r.ex.submit(buy({ key: 'd2:buy' }))).reason, 'UNKNOWN_ORDER'); // related orders are blocked
  const rec = await r.ex.reconcile();
  assert.deepEqual(rec.resolved, ['d1:buy']); assert.equal(r.ex.get('d1:buy').state, 'ACCEPTED'); assert.equal(r.ex.get('d1:buy').broker_id, 1000);
  assert.equal(r.st.posts, 1);
});

test('timeout before the broker accepted: not found, stays UNKNOWN until the owner decides, never re-POSTs', async () => {
  const r = rig(); r.st.faults.push('timeout-before-accept');
  await r.ex.submit(buy());
  const rec = await r.ex.reconcile();
  assert.equal(rec.unresolved[0].note, 'NOT_FOUND_OWNER_MUST_CONFIRM'); assert.equal(r.ex.get('d1:buy').state, 'UNKNOWN');
  assert.equal((await r.ex.submit(buy({ key: 'd3:buy' }))).reason, 'UNKNOWN_ORDER');
  assert.equal((await r.ex.submit(buy({ key: 'd3:other', ticker: 'AAPL_US_EQ' }))).state, 'ACCEPTED'); // other tickers are unaffected
  assert.equal(r.ex.ownerResolve('d1:buy', 'not_placed'), true);
  assert.equal(r.ex.get('d1:buy').state, 'REJECTED');
  assert.equal(r.st.posts, 2); // d1 once, the other ticker once
});

test('5xx and a garbled body are ambiguous, not failures', async () => {
  const r = rig(); r.st.faults.push('500-after-accept');
  assert.equal((await r.ex.submit(buy())).state, 'UNKNOWN');
  const q = rig(); q.st.faults.push('garbage-body');
  assert.equal((await q.ex.submit(buy())).state, 'UNKNOWN');
  assert.equal((await q.ex.reconcile()).resolved.length, 1); // the order really exists
});

test('429 is rejected once, never retried, and delays the next order', async () => {
  const r = rig(); r.st.faults.push('429');
  const a = await r.ex.submit(buy()); assert.equal(a.state, 'REJECTED'); assert.equal(a.note, 'RATE_LIMITED'); assert.equal(r.st.posts, 1);
  await r.ex.submit(buy({ key: 'd2:buy', ticker: 'AAPL_US_EQ' }));
  assert.ok(r.sleeps.at(-1) >= 4000, 'waited out the limit before the next order');
});

test('orders are spaced at least 2 seconds apart, even when submitted together', async () => {
  const r = rig();
  await Promise.all([r.ex.submit(buy()), r.ex.submit(buy({ key: 'k2', ticker: 'AAPL_US_EQ' })), r.ex.submit(buy({ key: 'k3', ticker: 'MSFT_US_EQ' }))]);
  assert.ok(r.sleeps.filter(x => x > 0).length >= 2);
});

test('reading active orders is spaced 5 seconds apart, and a failed read records why', async () => {
  const r = rig(); await r.ex.reconcile(); await r.ex.reconcile();
  assert.ok(r.sleeps.some(x => x >= 5000));
  r.ex.a.activeOrders = async () => ({ kind: 'limited', status: 429 }); await r.ex.reconcile();
  assert.match(r.db.prepare("select detail from broker_audit where event='RECONCILE_FAILED'").get().detail, /active limited 429/);
});

test('crash after SUBMITTING becomes UNKNOWN on restart and is never resent', async () => {
  const r = rig(); r.db.prepare("insert into intents(key,ticker,side,type,qty,price,state,created) values('d9','VOD_EQ','BUY','LIMIT','10','72.5','SUBMITTING',1)").run();
  assert.equal(r.ex.recover(), 1); assert.equal(r.ex.get('d9').state, 'UNKNOWN'); assert.equal(r.st.posts, 0);
  assert.equal((await r.ex.submit(buy({ key: 'd10' }))).reason, 'UNKNOWN_ORDER');
});

test('an order the system did not send halts trading until the owner acknowledges it', async () => {
  const r = rig(); r.st.foreign({ ticker: 'VOD_EQ', type: 'LIMIT', side: 'BUY', quantity: 1, limitPrice: 70 });
  const rec = await r.ex.reconcile(); assert.equal(rec.unexpected.length, 1); assert.equal(r.ex.halted(), 'UNEXPECTED_BROKER_ORDER');
  assert.equal((await r.ex.submit(buy())).reason, 'HALTED'); assert.equal(r.st.posts, 0);
  assert.equal(await r.ex.clearHalt(), false);
  r.ex.acknowledgeBrokerOrder(rec.unexpected[0]);
  assert.equal(await r.ex.clearHalt(), true); assert.equal((await r.ex.submit(buy())).state, 'ACCEPTED');
});

test('reconcile halts when the broker cannot be read, and resume needs a clean reconcile', async () => {
  const r = rig(); const real = r.ex.a.activeOrders; r.ex.a.activeOrders = async () => ({ kind: 'ambiguous', reason: 'TIMEOUT' });
  assert.equal((await r.ex.reconcile()).ok, false); assert.equal(r.ex.halted(), 'RECONCILE_UNAVAILABLE');
  assert.equal(await r.ex.clearHalt(), false);
  r.ex.a.activeOrders = real; assert.equal(await r.ex.clearHalt(), true);
});

test('invalid intents are refused and secrets never reach the database', async () => {
  const r = rig();
  for (const [i, bad] of [{ quantity: 0 }, { quantity: -3 }, { price: NaN }, { side: 'SHORT' }, { type: 'MARKET' }].entries())
    assert.ok(['INVALID_INTENT', 'NOT_CERTIFIED'].includes((await r.ex.submit(buy({ key: 'bad' + i, ...bad }))).reason));
  await r.ex.submit(buy());
  const dump = JSON.stringify([r.db.prepare('select * from intents').all(), r.db.prepare('select * from broker_audit').all()]);
  assert.ok(!dump.includes('K:S') && !dump.includes(Buffer.from('K:S').toString('base64')));
  assert.equal(r.st.posts, 1);
});
