import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../src/digest.js';

const at = s => Date.parse(s + 'Z');
const snap = () => ({ halt: null, stale: null, auto: true, nav: [{ date: '2026-12-01', nav: 1000, bench: 1000, cash: 1000 }, { date: '2026-12-02', nav: 1020, bench: 1010, cash: 500 }],
  holdings: [{ symbol: 'CMG', qty: 8, covered: true }], log: [{ at: at('2026-12-28T14:00:00'), kind: 'BUY', detail: 'ACCEPTED 2 ICE' }] });
function rig(ok = true) { const sent = [], mem = {}; return { sent, ok, state(n, v) { if (v === undefined) return mem[n] ?? null; mem[n] = v; }, async send(a) { if (!this.ok) return { sent: false }; sent.push(a); return { sent: true }; } }; }

test('one summary each weekday after the open, a scorecard on Saturday, a failed send tried again', async () => {
  const r = rig();
  assert.equal(await digest(r, snap, at('2026-12-28T14:59:00')), null);
  r.ok = false; await digest(r, snap, at('2026-12-28T15:00:00')); r.ok = true;
  await digest(r, snap, at('2026-12-28T15:01:00')); await digest(r, snap, at('2026-12-28T23:00:00'));
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0].message, /^Running\. Prices to 2026-12-02\. ACCEPTED 2 ICE\. Holding 8 CMG\. Since the start: picks \+2\.0%, just holding \+1\.0%\.$/);
  await digest(r, snap, at('2027-01-02T09:00:00')); await digest(r, snap, at('2027-01-03T12:00:00'));
  assert.equal(r.sent.length, 2); assert.equal(r.sent[1].title, 'Weekly scorecard'); assert.match(r.sent[1].message, /Practice orders this week: 1\./);
});
