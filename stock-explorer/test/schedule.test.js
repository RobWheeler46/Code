import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createScheduler } from '../src/schedule.js';

const at = s => Date.parse(s + 'Z');
function rig(start, results, db = new DatabaseSync(':memory:'), opts = {}) {
  let t = at(start), calls = 0; const queue = [...results];
  const s = createScheduler({ ...opts, db, at: '07:00', now: () => t, run: async () => { calls++; const r = queue.shift() ?? { ok: true, steps: 0 }; if (r instanceof Error) throw r; return r; } });
  return { s, db, calls: () => calls, set: x => { t = at(x); }, results: queue };
}

test('waits for the time, runs once a day, and does not repeat after success', async () => {
  const r = rig('2026-11-02T06:59:00', [{ ok: true, steps: 1, asOf: '2026-10-30' }]);
  assert.equal(await r.s.tick(), null); assert.equal(r.calls(), 0);
  r.set('2026-11-02T07:00:00'); assert.equal((await r.s.tick()).ok, true); assert.equal(r.calls(), 1);
  r.set('2026-11-02T12:00:00'); await r.s.tick(); r.set('2026-11-02T23:59:00'); await r.s.tick(); assert.equal(r.calls(), 1);
  r.set('2026-11-03T07:01:00'); await r.s.tick(); assert.equal(r.calls(), 2); // next day runs again
  assert.deepEqual([r.s.status().last.ok, r.s.status().last.day, r.s.status().at], [true, '2026-11-03', '07:00']);
});

test('a restart does not repeat a finished day, and a missed time is caught up', async () => {
  const a = rig('2026-11-02T07:05:00', []); await a.s.tick(); assert.equal(a.calls(), 1);
  const b = rig('2026-11-02T09:00:00', [], a.db); await b.s.tick(); assert.equal(b.calls(), 0); // new process, same database
  const c = rig('2026-11-03T15:00:00', []); await c.s.tick(); assert.equal(c.calls(), 1); // server was down at 07:00, ran when it came back
});

test('failures retry 30 minutes apart, stop at the daily limit, and stay visible', async () => {
  const r = rig('2026-11-02T07:00:00', [{ ok: false, issues: ['KO: HTTP_429'] }, new Error('network down'), { ok: false, issues: ['still bad'] }, { ok: true, steps: 1 }], undefined, { retries: 3 });
  await r.s.tick(); assert.equal(r.calls(), 1); assert.deepEqual([r.s.status().last.ok, r.s.status().last.detail], [false, 'KO: HTTP_429']);
  r.set('2026-11-02T07:20:00'); await r.s.tick(); assert.equal(r.calls(), 1); // too soon
  r.set('2026-11-02T07:31:00'); await r.s.tick(); assert.equal(r.calls(), 2); assert.equal(r.s.status().last.detail, 'network down'); // a thrown error is recorded, not crashed on
  r.set('2026-11-02T08:02:00'); await r.s.tick(); assert.equal(r.calls(), 3);
  r.set('2026-11-02T20:00:00'); await r.s.tick(); assert.equal(r.calls(), 3); // three tries used, so it stops for the day
  assert.equal(r.s.status().last.ok, false); assert.equal(r.results.length, 1);
  r.set('2026-11-03T07:00:00'); await r.s.tick(); assert.equal(r.calls(), 4); assert.equal(r.s.status().last.ok, true); // a fresh day starts again
});

test('only one run at a time, and a bad time setting is refused', async () => {
  let release; const gate = new Promise(ok => { release = ok; }), db = new DatabaseSync(':memory:'); let n = 0;
  const s = createScheduler({ db, at: '07:00', now: () => at('2026-11-02T08:00:00'), run: async () => { n++; await gate; return { ok: true, steps: 0 }; } });
  const first = s.tick(); assert.equal(await s.tick(), null); release(); await first; assert.equal(n, 1);
  for (const bad of ['7:00', '24:00', '07:60', '', undefined, 'noon']) assert.throws(() => createScheduler({ db, at: bad, run() {} }), /SHADOW_AUTO/);
});

test('a fetch that finds no newer session than expected is retried, then accepted, so a holiday never reads as a failure', async () => {
  const late = { ok: true, steps: 0, asOf: '2026-10-29' }; // on Monday 2 Nov the Friday 30 Oct session should exist
  const r = rig('2026-11-02T07:00:00', [late, late, late]);
  assert.equal((await r.s.tick()).ok, true); assert.equal(r.s.status().last.ok, false); assert.match(r.s.status().last.detail, /waiting for the 2026-10-30 session/);
  r.set('2026-11-02T07:31:00'); await r.s.tick(); assert.equal(r.s.status().last.ok, false);
  r.set('2026-11-02T08:02:00'); await r.s.tick(); assert.equal(r.calls(), 3);
  assert.equal(r.s.status().last.ok, true); assert.match(r.s.status().last.detail, /no session newer than 2026-10-29/);
  r.set('2026-11-02T12:00:00'); await r.s.tick(); assert.equal(r.calls(), 3); // done for the day
  const ok = rig('2026-11-03T07:00:00', [{ ok: true, steps: 1, asOf: '2026-11-02' }]); await ok.s.tick(); assert.equal(ok.s.status().last.ok, true); assert.equal(ok.calls(), 1);
});

test('after three quick tries it carries on every three hours, so a slow provider needs no button', async () => {
  const bad = { ok: false, issues: ['x'] }, r = rig('2026-11-02T07:00:00', [bad, bad, bad, bad, { ok: true, steps: 1 }]);
  for (const t of ['07:00', '07:31', '08:02']) { r.set(`2026-11-02T${t}:00`); await r.s.tick(); }
  r.set('2026-11-02T09:00:00'); await r.s.tick(); assert.equal(r.calls(), 3);
  r.set('2026-11-02T11:03:00'); await r.s.tick(); assert.equal(r.s.status().last.tries, 4);
  r.set('2026-11-02T14:04:00'); await r.s.tick(); assert.deepEqual([r.calls(), r.s.status().last.ok], [5, true]);
});
