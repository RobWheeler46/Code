import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { T212Demo, Executor } from '../src/broker.js';
import { Lifecycle } from '../src/lifecycle.js';
import { createFixture } from '../src/broker-fixture.js';
import { AutoTrader } from '../src/autotrade.js';
import { createAlerts } from '../src/alerts.js';
import * as Instruments from '../src/instruments.js';
import { weekdaysOn, collect, evaluate, attest, manual, MANUAL, LIMITS } from '../src/golive.js';

const D = s => Date.parse(s + 'T12:00:00Z'), DAY = 864e5;

test('weekdays on: weekends do not count, off and on again is handled, and only the window counts', () => {
  const ev = (a, k) => ({ at: D(a), kind: k });
  assert.equal(weekdaysOn([ev('2026-11-02', 'ENABLED')], D('2026-10-01'), D('2026-11-06')), 5); // Mon to Fri
  assert.equal(weekdaysOn([ev('2026-11-02', 'ENABLED')], D('2026-10-01'), D('2026-11-09')), 6); // the weekend is skipped, Monday counts
  assert.equal(weekdaysOn([ev('2026-11-02', 'ENABLED'), ev('2026-11-04', 'DISABLED'), ev('2026-11-06', 'ENABLED')], D('2026-10-01'), D('2026-11-06')), 4); // Mon Tue Wed, then Fri
  assert.equal(weekdaysOn([ev('2026-10-01', 'ENABLED')], D('2026-11-02'), D('2026-11-06')), 5); // earlier days outside the window are not counted
  assert.equal(weekdaysOn([], D('2026-10-01'), D('2026-11-06')), 0);
  assert.equal(weekdaysOn([ev('2026-11-02', 'ENABLED'), ev('2026-11-02', 'ENABLED')], D('2026-10-01'), D('2026-11-02')), 1); // a repeated switch on changes nothing
});

function rig() {
  const fx = createFixture(), db = new DatabaseSync(':memory:'); let t = D('2026-12-15');
  const ex = new Executor({ db, adapter: new T212Demo({ key: 'K', secret: 'S', fetchImpl: fx.fetchImpl }), now: () => t, sleep: async ms => { t += ms; } });
  const lc = new Lifecycle(ex), auto = new AutoTrader({ db, lc, now: () => t }); Instruments.init(db);
  const alerts = createAlerts({ db, topic: 'golive-test-topic-0123456789', fetchImpl: async () => ({ ok: true }), now: () => t });
  return { db, ex, lc, auto, alerts, now: () => t, at: x => { t = D(x); } };
}
const ids = r => Object.fromEntries(r.items.map(i => [i.id, i.ok]));
const ENV = { T212_CERTIFIED: ['AAPL', 'MSFT', 'XOM'].flatMap(s => [`LIMIT:${s}_US_EQ`, `STOP:${s}_US_EQ`]).join(',') };

test('a fresh system fails every automatic item and says why, and nothing is ready', () => {
  const r = rig(), out = evaluate(collect(r.db, {}, {}, r.now()));
  assert.equal(out.ready, false); assert.equal(out.total, 10 + MANUAL.length); assert.equal(out.met, 0);
  assert.ok(out.items.every(i => i.evidence.length > 0 && i.title.length > 10)); assert.match(out.next, /Not ready/);
});

test('each automatic item turns green only on its own evidence', async () => {
  const r = rig(), now = r.now(), q = (sql, ...a) => r.db.prepare(sql).run(...a);
  // 20 weekdays of automatic orders, no halts
  q("insert into auto_log(at,kind,key,detail) values(?,?,?,?)", now - 29 * DAY, 'ENABLED', null, 'owner');
  // two complete round trips, then a third: entry filled, a stop-or-exit sell filled
  for (const n of [1, 2, 3]) {
    q("insert into intents(key,decision,ticker,side,type,qty,price,state,created) values(?,?,?,?,?,?,?,?,?)", `e${n}`, null, 'AAPL_US_EQ', 'BUY', 'LIMIT', '1', '1', 'FILLED', 1);
    q("insert into intents(key,decision,ticker,side,type,qty,price,state,created) values(?,?,?,?,?,?,?,?,?)", `s${n}`, `e${n}`, 'AAPL_US_EQ', 'SELL', 'LIMIT', '1', '1', 'FILLED', 1);
    q('insert into lc_fill values(?,?)', `e${n}`, '1'); q('insert into lc_fill values(?,?)', `s${n}`, '1');
  }
  let out = ids(evaluate(collect(r.db, ENV, {}, now)));
  assert.deepEqual([out.practice_days, out.matched, out.certified], [true, true, true]);
  assert.deepEqual([out.instruments, out.alerts, out.kill, out.paper_days, out.signal], [false, false, false, false, false]);

  for (const s of ['AAPL', 'MSFT', 'XOM']) q('insert into instrument_check values(?,?,?,?,?,?)', s, s + '_US_EQ', 1, '', s, now);
  assert.equal(ids(evaluate(collect(r.db, ENV, {}, now))).instruments, true);
  q("update instrument_check set ok=0 where symbol='XOM'"); assert.equal(ids(evaluate(collect(r.db, ENV, {}, now))).instruments, false); // one bad share fails the item

  await r.alerts.test(); assert.equal(ids(evaluate(collect(r.db, ENV, { alertConfigured: true }, now))).alerts, true);
  assert.equal(ids(evaluate(collect(r.db, ENV, { alertConfigured: false }, now))).alerts, false);

  q("insert into broker_audit(at,key,event,detail) values(?,?,?,?)", now - DAY, null, 'KILL_SWITCH', 'x'); assert.equal(ids(evaluate(collect(r.db, ENV, {}, now))).kill, false); // stopped but never cleared
  q("insert into broker_audit(at,key,event,detail) values(?,?,?,?)", now - DAY / 2, null, 'HALT_CLEARED', ''); assert.equal(ids(evaluate(collect(r.db, ENV, {}, now))).kill, true);
  assert.equal(ids(evaluate(collect(r.db, ENV, { haltNow: 'OWNER_KILL_SWITCH' }, now))).kill, false); // still stopped now

  const paper = { days: 70, diffPct: 1.2 }; out = ids(evaluate(collect(r.db, ENV, { paper }, now)));
  assert.deepEqual([out.paper_days, out.paper_level], [true, true]);
  out = ids(evaluate(collect(r.db, ENV, { paper: { days: 70, diffPct: -0.5 } }, now))); assert.deepEqual([out.paper_days, out.paper_level], [true, false]);
  out = ids(evaluate(collect(r.db, ENV, { paper: { days: 10, diffPct: 5 } }, now))); assert.equal(out.paper_level, false); // a good week is not a track record
  assert.equal(ids(evaluate(collect(r.db, ENV, { signal: { verdict: 'weak', decisionDays: 900 } }, now))).signal, true);
  assert.equal(ids(evaluate(collect(r.db, ENV, { signal: { verdict: 'none', decisionDays: 900 } }, now))).signal, false);
});

test('a halt in the window fails the practice item, except the owner kill switch which is not a fault', () => {
  const r = rig(), now = r.now(), q = (sql, ...a) => r.db.prepare(sql).run(...a);
  q("insert into auto_log(at,kind,key,detail) values(?,?,?,?)", now - 29 * DAY, 'ENABLED', null, 'owner');
  assert.equal(ids(evaluate(collect(r.db, ENV, {}, now))).practice_days, true);
  q("insert into broker_audit(at,key,event,detail) values(?,?,?,?)", now - 3 * DAY, null, 'HALT', 'OWNER_KILL_SWITCH'); assert.equal(ids(evaluate(collect(r.db, ENV, {}, now))).practice_days, true);
  q("insert into broker_audit(at,key,event,detail) values(?,?,?,?)", now - 3 * DAY, null, 'HALT', 'POSITION_MISMATCH');
  const out = evaluate(collect(r.db, ENV, {}, now)), item = out.items.find(i => i.id === 'practice_days');
  assert.equal(item.ok, false); assert.match(item.evidence, /POSITION_MISMATCH/);
  q("insert into broker_audit(at,key,event,detail) values(?,?,?,?)", now - 40 * DAY, null, 'HALT', 'RECONCILE_UNAVAILABLE'); // old trouble outside the window
  assert.match(evaluate(collect(r.db, ENV, {}, now)).items[0].evidence, /1 halt:/);
});

test('manual items are ticked and unticked by the owner, and only known items are accepted', () => {
  const r = rig(); assert.deepEqual(manual(r.db), {});
  assert.equal(attest(r.db, 'terms', true, 123), true); assert.deepEqual(manual(r.db), { terms: 123 });
  assert.equal(attest(r.db, 'made_up', true), false); assert.deepEqual(Object.keys(manual(r.db)), ['terms']);
  assert.equal(attest(r.db, 'terms', false), true); assert.deepEqual(manual(r.db), {});
  for (const [id] of MANUAL) attest(r.db, id, true, Date.parse('2026-12-01T00:00:00Z'));
  const out = evaluate(collect(r.db, {}, {}, r.now())); assert.equal(out.items.filter(i => i.kind === 'manual' && i.ok).length, MANUAL.length);
  assert.match(out.items.at(-1).evidence, /^Ticked 2026-12-01/);
});

test('everything met says what happens next, and what that is not', () => {
  const r = rig(), now = r.now();
  const full = { alertConfigured: true, feed: { fills: 12, compared: 12, pending: 0, outOfRange: 0, atOpenCount: 6, meanAbsOpenDiffPct: 0.2 }, paper: { days: LIMITS.paperSessions, diffPct: 0 }, signal: { verdict: 'supports', decisionDays: 900 } };
  const base = collect(r.db, ENV, full, now);
  const out = evaluate({ ...base, weekdaysOn: 25, halts: [], unknownNow: 0, roundTrips: 4, uncheckedOrBad: [], alertTestRecent: true, killTested: true, manual: Object.fromEntries(MANUAL.map(([id]) => [id, now])) });
  assert.equal(out.ready, true); assert.equal(out.met, out.total); assert.match(out.next, /separate live deployment, which does not exist yet/); assert.match(out.next, /Nothing in this app can place a real order/);
});

test('the feed item needs enough real fills, all inside the day range, with a small gap at the open', () => {
  const r = rig(), now = r.now(), feed = o => ({ fills: 12, compared: 12, pending: 0, outOfRange: 0, atOpenCount: 5, meanAbsOpenDiffPct: 0.2, ...o });
  const at = f => evaluate(collect(r.db, ENV, { feed: f }, now)).items.find(i => i.id === 'feed');
  assert.equal(at(null).ok, false); assert.equal(at(null).evidence, 'No practice fills compared yet');
  assert.equal(at(feed()).ok, true); assert.match(at(feed()).evidence, /12 fills compared, 0 outside the range, average gap at the open 0\.20 percent/);
  assert.equal(at(feed({ compared: 9, fills: 9 })).ok, false); // nine is not ten
  assert.equal(at(feed({ outOfRange: 1 })).ok, false); // one fill outside the feed's range fails the item
  assert.equal(at(feed({ meanAbsOpenDiffPct: 0.7 })).ok, false); // a wide gap at the open fails it
  assert.equal(at(feed({ atOpenCount: 0, meanAbsOpenDiffPct: null })).ok, true); assert.match(at(feed({ atOpenCount: 0, meanAbsOpenDiffPct: null })).evidence, /none at the open yet/); // no fills at the open is not a failure
  assert.match(at(feed({ pending: 3 })).evidence, /3 waiting for the feed/);
});

test('the licensed data feed is an owner statement on the checklist', () => {
  assert.ok(MANUAL.some(([id, t]) => id === 'datafeed' && /licence allows automated personal trading/.test(t)));
  const r = rig(); attest(r.db, 'datafeed', true, 5); assert.equal(evaluate(collect(r.db, {}, {}, r.now())).items.find(i => i.id === 'datafeed').ok, true);
});
