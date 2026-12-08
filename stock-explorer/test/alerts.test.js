import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createAlerts, watch } from '../src/alerts.js';

const TOPIC = 'seai-test-topic-0123456789abcdef';
function rig(opts = {}) {
  let t = Date.parse('2026-11-02T10:00:00Z'); const sent = [], db = new DatabaseSync(':memory:');
  let behave = () => ({ ok: true, status: 200 });
  const fetchImpl = async (url, init) => { sent.push({ url, body: init.body, headers: init.headers }); return behave(); };
  const a = createAlerts({ db, topic: TOPIC, fetchImpl, now: () => t, ...opts });
  return { a, sent, db, tick: ms => { t += ms; }, fail: f => { behave = f; } };
}

test('the topic is the only secret, so a short or odd one is refused, and so is a non secure server', () => {
  const db = new DatabaseSync(':memory:');
  for (const bad of ['short', '', undefined, 'has spaces in it 0123456789', 'x'.repeat(65), 'a/b/c-0123456789abcdef']) assert.throws(() => createAlerts({ db, topic: bad }), /ALERT_NTFY_TOPIC/);
  for (const bad of ['http://ntfy.sh', 'ntfy.sh', 'https://ntfy.sh/path', 'https://evil.com/x?']) assert.throws(() => createAlerts({ db, topic: TOPIC, server: bad }), /ALERT_NTFY_SERVER/);
  assert.doesNotThrow(() => createAlerts({ db, topic: TOPIC, server: 'https://ntfy.example.org:8443' }));
});

test('one alert is sent with plain text headers, and the same alert is not repeated inside the cooldown', async () => {
  const r = rig();
  assert.deepEqual(await r.a.send({ key: 'k', title: 'Trading halted £', message: 'It stopped.', priority: 5, tags: 'rotating_light' }), { sent: true });
  const s = r.sent[0]; assert.equal(s.url, `https://ntfy.sh/${TOPIC}`); assert.equal(s.body, 'It stopped.');
  assert.deepEqual(s.headers, { Title: 'Trading halted ', Priority: '5', Tags: 'rotating_light' }); // non ASCII removed from the header
  assert.deepEqual(await r.a.send({ key: 'k', title: 't', message: 'again' }), { sent: false, reason: 'COOLDOWN' }); assert.equal(r.sent.length, 1);
  assert.equal((await r.a.send({ key: 'other', title: 't', message: 'm' })).sent, true);
  r.tick(6 * 3600e3 + 1); assert.equal((await r.a.send({ key: 'k', title: 't', message: 'after the cooldown' })).sent, true); // a problem that persists is mentioned again
});

test('a failed send never throws, does not start the cooldown, and is retried', async () => {
  const r = rig();
  r.fail(() => ({ ok: false, status: 503 })); assert.deepEqual(await r.a.send({ key: 'k', title: 't', message: 'm' }), { sent: false, reason: 'HTTP_503' });
  r.fail(() => { throw new Error('down'); }); assert.deepEqual(await r.a.send({ key: 'k', title: 't', message: 'm' }), { sent: false, reason: 'NETWORK' });
  r.fail(() => { throw Object.assign(new Error('x'), { name: 'AbortError' }); }); assert.equal((await r.a.send({ key: 'k', title: 't', message: 'm' })).reason, 'TIMEOUT');
  r.fail(() => ({ ok: true })); assert.equal((await r.a.send({ key: 'k', title: 't', message: 'm' })).sent, true); // the next attempt goes through
});

test('what the system state turns into: halts, unknown orders, missing stops, a failed fetch, and practice activity', async () => {
  const r = rig();
  const res = await watch(r.a, { halt: 'POSITION_MISMATCH', unknown: [{}, {}], unprotected: [{ ticker: 'AAPL_US_EQ' }], fetchFailed: { day: '2026-11-02', detail: 'KO: HTTP_404' },
    autoLog: [{ id: 7, kind: 'BUY', key: 'auto:2026-10-30:AAPL', detail: 'ACCEPTED 1 AAPL limit 202 stop 190' }, { id: 8, kind: 'FILLED', detail: 'bought 1 AAPL' }, { id: 9, kind: 'STOP_PLACED', detail: 'stop for 1 AAPL' },
      { id: 10, kind: 'SKIP', detail: 'HALTED' }, { id: 11, kind: 'BLOCKED', detail: 'NOT_CERTIFIED' }, { id: 12, kind: 'EXIT', detail: 'REQUESTED EDGE_LOST' }] });
  assert.equal(res.length, 4 + 4); assert.ok(res.every(x => x.sent)); // the skipped and blocked log lines are not alerts
  const by = k => r.sent.find(s => s.headers.Title === k);
  assert.match(by('Trading halted').body, /position mismatch/); assert.equal(by('Trading halted').headers.Priority, '5');
  assert.match(by('Order result unknown').body, /^2 practice order/); assert.match(by('Position without a stop').body, /^AAPL_US_EQ/);
  assert.match(by('Daily price fetch failed').body, /KO: HTTP_404/); assert.equal(by('Practice order filled').body, 'bought 1 AAPL');
  const again = await watch(r.a, { halt: 'POSITION_MISMATCH', unknown: [], unprotected: [] }); assert.deepEqual(again.map(x => x.reason), ['COOLDOWN']); // a standing problem is not repeated every minute
  assert.deepEqual(await watch(r.a, { halt: null, unknown: [], unprotected: [], autoLog: [] }), []); // quiet system, no alerts
  await watch(r.a, { replaced: { day: '2026-12-04', detail: '2026-12-03; IAG.L: history replaced, worst 2025-04-08 (5.6 percent, 9 days differ)' } });
  await watch(r.a, { stale: { date: '2026-12-01', days: 7 } }); assert.match(by('Automatic buying paused').body, /^Prices are 7 days old/);
  assert.match(by('Price history replaced').body, /revised history for: IAG\.L: history replaced/);
});

test('messages carry nothing sensitive: only reasons, share symbols and counts', async () => {
  const r = rig();
  await watch(r.a, { halt: 'RECONCILE_UNAVAILABLE', unknown: [{ key: 'k1', qty: '500', price: '99999', secret: 'S3CRET' }], unprotected: [{ ticker: 'XOM_US_EQ', held: 1234.5, stop: '88.8' }] });
  assert.equal(r.sent.length, 3); const text = JSON.stringify(r.sent.map(s => [s.body, s.headers])); // what is sent, not the address it goes to
  assert.doesNotMatch(text, /S3CRET|99999|1234|88\.8|500|k1/);
});

test('status says where alerts go without revealing the topic', async () => {
  const r = rig(); assert.deepEqual(r.a.status(), { enabled: true, server: 'ntfy.sh', lastSent: null });
  await r.a.test(); assert.match(r.a.status().lastSent, /^2026-11-02T10:00:00/); assert.doesNotMatch(JSON.stringify(r.a.status()), new RegExp(TOPIC));
  assert.equal(r.sent.at(-1).body, 'Phone alerts are working.');
});
