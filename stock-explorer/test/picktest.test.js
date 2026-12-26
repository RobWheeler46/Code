import test from 'node:test';
import assert from 'node:assert/strict';
import { pickTest, judge, FROM } from '../scripts/pick-test.js';
import * as E from '../src/engine.js';

// Ten shares that each grow at their own steady rate: a picker that knows the rate must beat holding all ten, its opposite must not.
function data(total = FROM + 21 * 60 + 2) {
  const dates = Array.from({ length: total }, (_, i) => new Date(Date.UTC(2010, 0, 1) + i * 864e5).toISOString().slice(0, 10));
  const insts = Array.from({ length: 10 }, (_, k) => {
    const bars = dates.map((_, d) => { const c = 100 * Math.pow(1 + k * .0001, d); return { o: c, h: c * 1.001, l: c * .999, c, v: 1e7 }; });
    return { t: 'S' + k, name: 'S' + k, mkt: 'US', sector: 'x', p0: 100, spread: 2, ccy: 'USD', bars, fund: [], ind: E.indicators(bars), divs: null };
  });
  return { insts, dates, total, fx: dates.map(() => .8), index: dates.map((_, d) => insts.reduce((a, x) => a + x.bars[d].c, 0) / 1000), spreadMult: 1 };
}

test('pick test: a picker that finds the fastest growers passes, the opposite fails, and costs are charged', () => {
  const r = pickTest(data(), { best: (D, d, x) => x.i, worst: (D, d, x) => -x.i });
  assert.equal(r.periods, 60);
  assert.ok(r.results.best.excess > 2, String(r.results.best.excess));
  assert.equal(r.results.worst.pass, false);
  assert.ok(r.results.worst.excess < 0);
  const same = judge([.01, .02], [.01, .02]); assert.equal(same.excess, 0); assert.equal(same.pass, false);
});
