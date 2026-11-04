import test from 'node:test';
import assert from 'node:assert/strict';
import * as E from '../src/engine.js';
import { dayIC, scoreHistory, signalCheck, verdict } from '../src/signalcheck.js';

// Small seeded generator so the planted data is identical on every run.
const lcg = seed => { let a = seed >>> 0; const u = () => { a = (Math.imul(a, 1664525) + 1013904223) >>> 0; return a / 4294967296; }; return { u, n: () => Math.sqrt(-2 * Math.log(u() || 1e-9)) * Math.cos(2 * Math.PI * u()) }; };

// Engine-shaped data. trend > 0 plants persistent per-share trends (momentum should work); trend = 0 is a pure random walk.
// `lateSeed` swaps the random stream after day `cut`, so two datasets agree exactly before it.
function plant({ seed = 1, trend = 0, lateSeed = null, cut = 300 } = {}) {
  const base = E.genData(seed, null), T = E.TOTAL;
  const insts = base.insts.map((x, i) => {
    let r = lcg(seed * 977 + i), tr = 0, prev = x.p0; const bars = [];
    for (let d = 0; d < T; d++) {
      if (d === cut && lateSeed) r = lcg(lateSeed * 31 + i);
      if (d % 40 === 0) tr = trend * (r.u() < .5 ? -1 : 1);
      const o = prev, c = o * (1 + tr + .01 * r.n());
      bars.push({ o, h: Math.max(o, c) * 1.004, l: Math.min(o, c) * .996, c, v: x.bars[d].v }); prev = c;
    }
    return { ...x, bars, fund: [], ind: E.indicators(bars) }; // no company accounts, as in the real run: scores are price and chart signals only
  });
  const g = (x, d) => x.mkt === 'UK' ? .01 : base.fx[d];
  const index = Array.from({ length: T }, (_, d) => insts.reduce((a, x) => a + x.bars[d].c * g(x, d) / (x.p0 * g(x, 0)), 0) / insts.length);
  return { ...base, insts, index, total: T };
}

test('rank correlation: perfect, reversed, ties, too few shares', () => {
  assert.equal(dayIC([1, 2, 3, 4, 5], [10, 20, 30, 40, 50]), 1);
  assert.equal(dayIC([1, 2, 3, 4, 5], [5, 4, 3, 2, 1]), -1);
  assert.equal(dayIC([5, 5, 5, 5, 5], [1, 2, 3, 4, 5]), null); // a constant score says nothing
  assert.ok(Math.abs(dayIC([1, 1, 2, 2, 3], [1, 2, 3, 4, 5]) - 0.9) < 0.1); // ties share a rank
  assert.equal(dayIC([1, 2, 3], [1, 2, 3]), null);
});

test('outcomes are measured from the next open, never from the decision day', () => {
  const D = plant({ trend: .004 }), days = scoreHistory(D), day = days[10], row = day.rows[0];
  const b = D.insts.find(x => x.t === row.symbol).bars;
  assert.equal(row.f[5], b[day.d + 5].c / b[day.d + 1].o - 1); assert.equal(row.f[20], b[day.d + 20].c / b[day.d + 1].o - 1);
  assert.equal(days.at(-1).rows[0].f[5], undefined); // the last days have no outcome yet and are not guessed
});

test('no peeking: scores before a cut do not change when later prices change', () => {
  const a = scoreHistory(plant({ trend: .004 })), b = scoreHistory(plant({ trend: .004, lateSeed: 99 }));
  const early = a.filter(x => x.d < 300).map(x => x.rows.map(r => [r.symbol, r.score])), early2 = b.filter(x => x.d < 300).map(x => x.rows.map(r => [r.symbol, r.score]));
  assert.ok(early.length > 100); assert.deepEqual(early, early2);
  assert.notDeepEqual(a.filter(x => x.d >= 320).map(x => x.rows.map(r => r.score)), b.filter(x => x.d >= 320).map(x => x.rows.map(r => r.score))); // and the late part really did differ
});

test('planted momentum is detected: positive correlation, top third beats bottom third, verdict supports', () => {
  const r = signalCheck(plant({ trend: .004 })), h = r.horizons[10];
  assert.ok(h.enough && h.ic > .1, 'mean rank correlation ' + h.ic); assert.ok(h.t >= 2); assert.ok(h.spread > 0 && h.topBeatBottomPct > 55);
  assert.equal(r.verdict, 'supports'); assert.ok(r.signals[0].ic > 0 && r.monthly.length > 3);
});

test('a pure random walk is not reported as a signal', () => {
  for (const seed of [1, 2, 3]) {
    const r = signalCheck(plant({ seed, trend: 0 })), h = r.horizons[10];
    assert.ok(Math.abs(h.ic) < .15, `seed ${seed}: ${h.ic}`); assert.notEqual(r.verdict, 'supports', `seed ${seed}`);
  }
});

test('verdict thresholds are fixed and refuse thin data', () => {
  assert.equal(verdict({ enough: true, ic: .05, t: 2.1 }), 'supports'); assert.equal(verdict({ enough: true, ic: .05, t: 1.4 }), 'weak');
  assert.equal(verdict({ enough: true, ic: .05, t: .5 }), 'none'); assert.equal(verdict({ enough: true, ic: -.2, t: -3 }), 'none');
  assert.equal(verdict({ enough: false }), 'not_enough_data'); assert.equal(verdict(undefined), 'not_enough_data');
  assert.equal(signalCheck({ ...plant(), total: 160 }).horizons[10].enough, false);
});

test('the caveats describe the data that was actually checked', () => {
  const none = signalCheck(plant({ trend: .004 })), text = c => c.caveats.join(' ');
  assert.match(text(none), /Only price, volume and chart signals were scored/); assert.doesNotMatch(text(none), /not connected|two years/);
  assert.match(text(none), /about 2 years/); // 400 sessions
  const D = plant({ trend: .004 }); D.insts[0].fund = [{ at: 200, rg: 5 }]; D.insts[1].fund = [{ at: 200, rg: 6 }];
  assert.match(text(signalCheck(D)), /accounts data was used for 2 of 12 shares/);
});
