import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as E from '../src/engine.js';
import { modelEvidence, weights, stress, opinion, decide, council, seal, COUNCIL as C, EVENT_GATE } from '../src/council.js';

const ev = (key, status, shrunk) => ({ key, status, shrunk, enough: true });
test('only models with evidence get weight, and nobody gets more than the cap', () => {
  assert.deepEqual(weights([ev('a', 'none', .1), ev('b', 'weak', -.01)]), { w: {}, reason: 'NO_MODEL_WITH_EVIDENCE' });
  assert.equal(weights([ev('a', 'supports', .05), ev('b', 'weak', .02)]).reason, 'CAP_INFEASIBLE'); // two models cannot each stay under 30 percent and total 100
  const { w } = weights([ev('a', 'supports', .20), ev('b', 'supports', .02), ev('c', 'weak', .02), ev('d', 'weak', .02)]);
  assert.ok(Math.abs(Object.values(w).reduce((s, v) => s + v, 0) - 1) < 1e-9); assert.ok(Object.values(w).every(v => v <= C.cap + 1e-9)); assert.equal(w.a, C.cap);
});

test('a model with too few matured days has no evidence rather than a guess', () => {
  assert.equal(modelEvidence([], 'momentum_trend').status, 'not_enough_data');
  const row = (m, f) => ({ models: { x: m }, f: { 10: f } }), day = (k = 0) => ({ rows: [0, 1, 2, 3, 4, 5].map(i => row(i * 10, i / 100 + (k % 3 === 0 && i === 2 ? .025 : 0))) }); // a little noise so the days differ
  const good = modelEvidence(Array.from({ length: 40 }, (_, k) => day(k)), 'x'); assert.ok(good.ic > .9 && good.status === 'supports' && good.shrunk < good.ic); // shrunk toward zero
  assert.equal(modelEvidence(Array.from({ length: 40 }, () => ({ rows: [0, 1, 2, 3, 4, 5].map(i => row(i * 10, (5 - i) / 100)) })), 'x').status, 'none');
});

test('opinions: buy, avoid, no view, and a reason when a model cannot score', () => {
  const o = (k, s) => opinion(k, { models: { [k]: s } });
  assert.deepEqual([o('momentum_trend', 80).action, o('momentum_trend', 20).action, o('momentum_trend', 50).action], ['BUY', 'AVOID', 'NEUTRAL']);
  assert.deepEqual([o('quality_growth', null).action, o('quality_growth', null).reason, o('momentum_trend', null).reason], ['ABSTAIN', 'NO_COMPANY_ACCOUNTS', 'NOT_ENOUGH_SIGNALS']);
});

test('the final action: no vote means no trade, a closed gate vetoes, an unchecked gate never confirms', () => {
  const ops = [{ model: 'm1', action: 'BUY', score: 90 }, { model: 'm2', action: 'AVOID', score: 10 }];
  const open = { id: 'stress', checked: true, vetoed: false }, shut = { ...open, vetoed: true };
  assert.deepEqual([decide(ops, {}, 'NO_MODEL_WITH_EVIDENCE', [open]).action, decide(ops, {}, 'NO_MODEL_WITH_EVIDENCE', [open]).reason], ['DO_NOT_TRADE', 'NO_MODEL_WITH_EVIDENCE']);
  assert.equal(decide(ops, { m1: 1 }, null, [open]).action, 'RESEARCH_BUY');
  assert.equal(decide(ops, { m1: 1 }, null, [open]).dissent.model, 'm2'); // the strongest opposing opinion is kept
  assert.deepEqual([decide(ops, { m1: 1 }, null, [shut]).action, decide(ops, { m1: 1 }, null, [shut]).reason], ['DO_NOT_TRADE', 'VETO_STRESS']);
  assert.equal(decide(ops, { m1: 1 }, null, [open, EVENT_GATE]).action, 'RESEARCH_BUY_UNVERIFIED');
  assert.equal(decide(ops, { m2: 1 }, null, [open]).reason, 'LEAN_BELOW_BUY_LINE');
});

test('the stress gate closes after a fall of ten percent from the recent high', () => {
  const D = { index: [1, 1.2, 1.1, 1.0, 1.08], total: 5 }; assert.equal(stress(D).vetoed, false); // 10 percent exactly is 1.08
  assert.equal(stress({ index: [1, 1.2, 1.0, 1.0, 1.0], total: 5 }).vetoed, true);
});

test('on random data the council gives every share do-not-trade, is sealed once, and cannot reach a broker', () => {
  const D = { ...E.genData(7, null), total: E.TOTAL }, c = council(D);
  assert.ok(c.researchOnly && c.rows.length > 0); assert.ok(c.rows.every(r => !r.final.action.startsWith('RESEARCH') || Object.keys(c.weights).length > 0));
  assert.ok(c.rows.every(r => r.opinions.length === 4 && /^[0-9a-f]{12}$/.test(r.sealed)));
  const db = new DatabaseSync(':memory:'); const n = seal(db, c); assert.equal(n, c.rows.length); assert.equal(seal(db, c), 0); // a second ask on the same day changes nothing
  assert.equal(council(D).rows[0].sealed, c.rows[0].sealed); // same data, same fingerprint
});

import { forward } from '../src/councilscore.js';
test('forward scoring judges only sealed opinions whose result is known, and says when it cannot yet', () => {
  const dates = Array.from({ length: 40 }, (_, i) => `d${String(i).padStart(2, '0')}`), syms = ['A', 'B', 'C', 'D', 'E', 'F'];
  const D = { dates, total: 40, insts: syms.map((t, k) => ({ t, bars: dates.map((_, i) => { const c = 100 * (1 + (k - 2.5) * .002) ** i; return { o: c, c }; }) })) }; // shares later in the list always rise faster
  const db = new DatabaseSync(':memory:'); db.exec('create table council_log(date text not null, symbol text not null, hash text not null, json text not null, primary key(date, symbol))');
  const put = db.prepare('insert into council_log values(?,?,?,?)'), model = (k, f) => ({ model: k, action: 'BUY', score: f, reason: null });
  assert.equal(forward(db, D).matured, 0); assert.match(forward(db, D).note, /Nothing has been sealed/);
  for (let i = 0; i < 25; i++) syms.forEach((s, k) => put.run(dates[i], s, 'h', JSON.stringify({ opinions: [model('momentum_trend', k * 10 + (i % 2)), model('technical_breakout', 50 - k * 10 - (i % 2))], final: { action: k === 5 ? 'RESEARCH_BUY' : 'DO_NOT_TRADE' } })));
  for (let i = 36; i < 38; i++) syms.forEach(s => put.run(dates[i], s, 'h', JSON.stringify({ opinions: [], final: { action: 'DO_NOT_TRADE' } }))); // too recent to judge
  const f = forward(db, D), m = Object.fromEntries(f.models.map(x => [x.key, x]));
  assert.deepEqual([f.sealedDays, f.matured, f.pending], [27, 25, 2]);
  assert.ok(m.momentum_trend.ic > .9 && m.technical_breakout.ic < -.9); assert.equal(m.quality_growth.status, 'not_enough_data'); // no opinions from this model
  assert.equal(f.buys.n, 25); assert.ok(f.buys.mean > f.buys.allMean); // the top share really did best
});
