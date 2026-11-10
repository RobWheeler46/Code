import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as E from '../src/engine.js';
import { explain } from '../src/metrics.js';
import { fit, predict } from '../src/model.js';
import { GLOSSARY } from '../src/glossary.js';

const run = (capital, seed, scenario = null, n = 400) => { const s = E.createSim({ capital, seed, scenario }); E.advance(s, n); return s; };

test('sizing matches the SDD worked example (21 shares at 0.5% risk)', () => {
  const r = E.sizeQty({ nav: 300000, price: 1000, stop: 930, g: .01, freeCash: 300000, headroom: { GROSS_LIMIT: 180000, COUNTRY_LIMIT: 120000, SECTOR_LIMIT: 75000 } });
  assert.equal(r.qty, 21); assert.equal(r.binding, 'RISK_BUDGET'); assert.equal(r.notional, 21000);
});

test('below the minimum order the answer is skip', () => {
  const r = E.sizeQty({ nav: 100000, price: 1000, stop: 930, g: .01, freeCash: 100000, headroom: { GROSS_LIMIT: 60000, COUNTRY_LIMIT: 40000, SECTOR_LIMIT: 25000 } });
  assert.equal(r.qty, 7); assert.equal(r.ok, true); // £70
  const t = E.sizeQty({ nav: 100000, price: 1000, stop: 930, g: .01, freeCash: 100000, headroom: { GROSS_LIMIT: 3000, COUNTRY_LIMIT: 40000, SECTOR_LIMIT: 25000 } });
  assert.equal(t.ok, false);
});

test('same seed and config give identical journals and money', () => {
  const a = run(3000, 7), b = run(3000, 7), c = run(3000, 8);
  assert.equal(E.short(a.journal), E.short(b.journal)); assert.equal(a.cash, b.cash);
  assert.notEqual(E.short(a.journal), E.short(c.journal));
});

for (const cap of [1000, 3000, 5000]) test(`readiness checks hold for £${cap} over several seeds`, () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    const s = run(cap, seed);
    for (const c of E.checks(s)) assert.ok(c.pass, `${c.name} (seed ${seed})`);
    assert.equal(s.cursor, E.TOTAL);
    for (const o of s.orders.filter(o => o.side === 'BUY' && o.state === 'FILLED')) assert.ok(s.fills.find(f => f.id === o.fill).day > o.day, 'no same session fill');
  }
});

test('a gap through the stop fills worse than the stop and the run still balances', () => {
  let gaps = 0;
  for (const seed of [1, 2, 3, 4, 5, 6]) for (const atDay of [40, 80, 120, 160]) {
    const s = run(3000, seed, { type: 'gap_down', size: .15, atDay });
    for (const f of s.fills.filter(f => f.reason === 'STOP_GAP')) {
      const st = s.orders.find(o => o.symbol === f.symbol && o.type === 'STOP' && o.fill === f.id);
      assert.ok(f.px < st.stop, 'gap fill is worse than the stop'); gaps++;
    }
    assert.ok(E.checks(s).every(c => c.pass));
  }
  assert.ok(gaps > 0, 'scenario produced at least one gap through a stop');
});

test('owner pause blocks new buys; emergency stop cancels pending buys', () => {
  const s = E.createSim({ capital: 3000, seed: 1, scenario: null });
  E.control(s, 'pause'); E.advance(s, 120);
  assert.equal(s.orders.filter(o => o.side === 'BUY').length, 0);
  const t = E.createSim({ capital: 3000, seed: 1, scenario: null });
  for (let i = 0; i < 200 && !t.orders.some(o => o.state === 'PENDING' && o.side === 'BUY'); i++) E.advance(t, 1);
  assert.ok(t.orders.some(o => o.state === 'PENDING' && o.side === 'BUY'), 'found a pending buy');
  E.control(t, 'emergency-stop');
  assert.equal(t.orders.filter(o => o.state === 'PENDING' && o.side === 'BUY').length, 0);
});

test('ensemble score is the rounded weighted mean; forecasts are not invented', () => {
  const s = run(3000, 1, null, 30), r = s.latest.rows.find(x => x.score != null), w = s.latest.weights;
  const used = Object.keys(w).filter(k => r.models[k] != null);
  assert.equal(r.score, Math.round(used.reduce((a, k) => a + r.models[k] * w[k], 0) / used.reduce((a, k) => a + w[k], 0)));
  assert.equal(r.models.predictive, null);
  for (const id of ['forecast_return', 'profit_probability']) { const e = explain(s, id); assert.equal(e.output, null); assert.equal(e.evidenceStatus, 'not_reproducible'); }
  assert.equal(explain(s, 'nope').evidenceStatus, 'unavailable');
  assert.equal(explain(s, 'total_value').mode, 'SYNTHETIC_DEMO');
});

test('every glossary key used by the UI is defined', () => {
  const src = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const keys = [...src.matchAll(/\bhelp\('([a-z_]+)'\)/g)].map(m => m[1]);
  assert.ok(keys.length > 10);
  for (const k of keys) assert.ok(GLOSSARY[k], `unknown glossary key: ${k}`);
});

test('ridge fit recovers a known linear rule', () => {
  const X = [], y = [];
  for (let i = 0; i < 200; i++) { const a = Math.sin(i) / 2, b = Math.cos(i * 1.7) / 2; X.push([a, b]); y.push(0.5 + 2 * a - 3 * b); }
  const w = fit(X, y, 1e-9);
  assert.ok(Math.abs(w[0] - .5) < 1e-3 && Math.abs(w[1] - 2) < 1e-3 && Math.abs(w[2] + 3) < 1e-3);
  assert.ok(Math.abs(predict(w, [.1, .2]) - (0.5 + .2 - .6)) < 1e-3);
});

test('forecast training never uses an outcome that was not yet known', () => {
  for (const seed of [1, 2, 3]) {
    const s = E.createSim({ capital: 3000, seed, scenario: null }); let seen = new Set();
    for (let i = 0; i < 250; i++) { E.advance(s, 1); const m = s.model; assert.ok(m.lastLabelDay == null || m.lastLabelDay <= m.attemptDay, 'label known by training day'); seen.add(m.status); }
    assert.ok(seen.has('insufficient_data'), 'starts untrained');
  }
});

test('forecast explanation is real when the model is validated and absent otherwise', () => {
  let validated = 0;
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const s = run(3000, seed, null, 250), r = s.latest.rows.find(x => x.eligible);
    const e = explain(s, 'forecast_return', r.symbol);
    if (s.model.status === 'validated') { validated++; assert.equal(e.evidenceStatus, 'reproducible'); assert.match(e.output, /%$/); assert.equal(r.models.predictive != null, true); }
    else { assert.equal(e.evidenceStatus, 'not_reproducible'); assert.equal(e.output, null); assert.equal(r.pred, null); assert.equal(r.models.predictive, null); }
  }
  assert.ok(validated > 0, 'at least one seed ends with a validated model');
});

test('a very high smallest gain stops every buy that has a validated forecast', () => {
  for (const seed of [2, 8]) {
    const t = E.createSim({ capital: 3000, seed, scenario: null }); t.cfg.minEdgePct = 10; E.advance(t, 400);
    for (const j of t.journal.filter(j => j.type === 'BUY')) assert.equal(j.data.edgeChecked, false, 'only buys without a forecast get through');
    assert.ok(t.journal.some(j => j.codes[0] === 'NO_EDGE'), 'gate fired');
  }
});

test('dividends: paid on the ex date to whoever held the share the day before, after 15 percent tax, in the cash ledger, and the held-equally comparison collects them too', () => {
  const s = E.createSim({ capital: 3000, seed: 3, scenario: null }); let guard = 0;
  while (!Object.keys(s.positions).length && guard++ < 400) E.stepDay(s);
  const p = Object.values(s.positions)[0]; assert.ok(p, 'a position was opened');
  const d = s.cursor, date = E.dt(s, d), x = s.data.insts[p.i];
  x.divs = { [date]: 1.25 }; // the share goes ex dividend on the next day
  const benchBefore = E.stepDay(s) && s.nav.at(-1).bench; // one day with the dividend
  const e = s.ledger.filter(l => l.kind === 'DIVIDEND'); assert.equal(e.length, 1);
  assert.equal(e[0].pence, Math.round(p.qty * 1.25 * (1 - E.DIV_WHT) * E.gbpPer(s.data, p.i, d) * 100));
  assert.ok(s.benchDiv > 0, 'the comparison holds units of the same share, so it collects too');
  assert.equal(s.ledger.reduce((a, l) => a + l.pence, 0), s.cash, 'the ledger still balances');
  const t = E.createSim({ capital: 3000, seed: 3, scenario: null }); E.advance(t, 60); const u = E.createSim({ capital: 3000, seed: 3, scenario: null }); E.advance(u, 60);
  assert.deepEqual(t.nav, u.nav, 'with no dividends stored nothing changes');
});
