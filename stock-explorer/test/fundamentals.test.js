import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { extract, fetchFacts, COMPANIES } from '../src/edgar.js';
import { quarters, ttm, buildFund } from '../src/fundamentals.js';

const apple = JSON.parse(fs.readFileSync(new URL('./fixtures/edgar-AAPL.json', import.meta.url), 'utf8'));
const bn = x => Math.round(x / 1e7) / 100; // to billions, two places

test('real Apple filings: trailing revenue equals what Apple reported, and appears only after the filing day', () => {
  const F = extract(apple), q = quarters(F.flows.rev);
  assert.equal(bn(ttm(q, '2024-10-31')), 385.60); // three quarters of FY24 plus Q4 FY23
  assert.equal(bn(ttm(q, '2024-11-01')), 385.60); // the annual report was filed on 1 Nov 2024: not usable that same day
  assert.equal(bn(ttm(q, '2024-11-02')), 391.04); // FY2024 revenue as reported
  assert.equal(bn(ttm(q, '2024-11-02', 4)), 383.29); // FY2023 revenue as reported
  assert.equal(bn(q.find(x => x.e === '2024-09-28').v), 94.93); // Q4 is the year minus nine months
  assert.equal(ttm(quarters(F.flows.eps), '2024-11-02').toFixed(2), '6.08'); // FY2024 diluted earnings per share
});

test('a label change over the years is bridged: old and new labels both feed one series', () => {
  const q = quarters(extract(apple).flows.rev);
  assert.equal(bn(q.find(x => x.e === '2017-12-30').v), 88.29); // reported under the old label
  assert.ok(q.some(x => x.e >= '2025-06-01')); // and the new label carries on
  const ends = q.map(x => x.e); assert.deepEqual(ends, [...ends].sort()); assert.equal(new Set(ends).size, ends.length);
});

// Build cumulative facts (3, 6, 9, 12 months) from quarterly numbers, the way filings report them.
function cum(year, qv, filedDays) {
  const ends = [`${year}-03-31`, `${year}-06-30`, `${year}-09-30`, `${year}-12-31`]; let run = 0;
  return qv.map((v, i) => { run += v; return { s: `${year}-01-01`, e: ends[i], v: run, f: filedDays[i] }; });
}
const FILED = y => [`${y}-05-01`, `${y}-08-01`, `${y}-11-01`, `${y + 1}-02-15`];
const flow = (qa, qb) => [...cum(2022, qa, FILED(2022)), ...cum(2023, qb, FILED(2023))];
const inst = (e, v, f) => ({ e, v, f });
const F = {
  flows: { rev: flow([100, 110, 120, 130], [120, 130, 140, 150]), ni: flow([10, 11, 12, 13], [12, 13, 14, 15]), eps: flow([1, 1.1, 1.2, 1.3], [1.2, 1.3, 1.4, 1.5]),
    opinc: flow([15, 16, 17, 18], [19, 20, 21, 20]), ocf: flow([15, 15, 15, 15], [17, 17, 18, 18]), capex: flow([5, 5, 5, 5], [5, 5, 5, 5]), shares: [{ s: '2023-10-01', e: '2023-12-31', v: 10, f: '2024-02-15' }] },
  inst: { equity: [inst('2023-12-31', 200, '2024-02-15')], debt: [inst('2023-12-31', 100, '2024-02-15')] },
};

test('quarters are built from running totals, and a quarter is known from the later filing it needs', () => {
  const q = quarters(F.flows.rev);
  assert.deepEqual(q.map(x => x.v), [100, 110, 120, 130, 120, 130, 140, 150]);
  assert.deepEqual(q.slice(0, 4).map(x => x.f), ['2022-05-01', '2022-08-01', '2022-11-01', '2023-02-15']);
});

test('trailing sums need four consecutive quarters; a hole gives nothing rather than a wrong number', () => {
  const q = quarters(F.flows.rev);
  assert.equal(ttm(q, '2024-03-01'), 540); assert.equal(ttm(q, '2024-03-01', 4), 460);
  assert.equal(ttm(q, '2023-12-01'), 520); assert.equal(ttm(q, '2023-12-01', 4), null); // a year earlier is not yet known
  assert.equal(ttm(q, '2022-09-01'), null);
  const hole = q.filter(x => x.e !== '2023-03-31'); assert.equal(ttm(hole, '2024-03-01'), null); // a missing quarter breaks the run
});

test('ratios from known figures: growth, return on capital, debt, price to earnings, free cash flow yield', () => {
  const dates = ['2023-12-15', '2024-02-15', '2024-02-16', '2024-03-01'], closes = [100, 100, 100, 108];
  const fund = buildFund(F, dates, closes), at = i => fund.find(e => e.at === i);
  assert.ok(at(0), 'something was known by mid December 2023'); assert.equal(at(0).rg, null); assert.equal(at(0).lev, null); // no balance sheet yet, no prior year yet
  assert.equal(at(1).rg, null); assert.equal(at(1).lev, null); // the full year report is filed on the 15th: still not usable that day
  const e = at(3); // 1 March 2024: everything filed on 15 Feb 2024 is usable
  assert.equal(e.rg, 17.3913); assert.equal(e.eg, 17.3913); // 540/460 and 54/46
  assert.equal(e.pe, 20); // 108 / 5.4
  assert.equal(e.lev, .5); assert.equal(e.roic, 21.0667); // 80 * 0.79 / 300
  assert.equal(e.fcf, 4.6296); // (70 - 20) / (10 * 108)
  assert.equal(at(2).pe, 18.5185); // the same day's close drives the price ratios: 100 / 5.4
});

test('the same figures filed a day later change nothing before that day (no peeking)', () => {
  const late = JSON.parse(JSON.stringify(F)); for (const k of Object.keys(late.flows)) for (const p of late.flows[k]) if (p.f === '2024-02-15') p.f = '2024-02-20';
  const dates = ['2024-02-16', '2024-02-19', '2024-02-21'], c = [100, 100, 100];
  assert.equal(buildFund(F, dates, c).find(e => e.at === 0).rg, 17.3913); assert.equal(buildFund(late, dates, c).find(e => e.at === 0)?.rg ?? null, null);
  assert.equal(buildFund(late, dates, c).find(e => e.at === 2).rg, 17.3913);
});

test('loss making or shrinking companies give no growth or price to earnings rather than nonsense', () => {
  const bad = JSON.parse(JSON.stringify(F)); bad.flows.ni = flow([-10, -11, -12, -13], [-12, -13, -14, -15]); bad.flows.eps = flow([-1, -1, -1, -1], [-1, -1, -1, -1]); bad.inst.equity = [inst('2023-12-31', -50, '2024-02-15')];
  const e = buildFund(bad, ['2024-03-01'], [100])[0];
  assert.equal(e.eg, null); assert.equal(e.pe, null); assert.equal(e.lev, null); // negative equity: leverage unknown
  assert.equal(e.roic, 126.4); // capital is debt 100 plus equity -50 = 50, so 80 * 0.79 / 50
  assert.ok(e.rg != null); // revenue growth still stands
});

test('extraction: earliest filing wins, other forms and bad values are ignored, parts of debt are added up', () => {
  const raw = { entityName: 'Test Co', facts: { 'us-gaap': {
    Revenues: { units: { USD: [{ start: '2023-01-01', end: '2023-03-31', val: 100, form: '10-Q', filed: '2023-05-01' }, { start: '2023-01-01', end: '2023-03-31', val: 90, form: '10-Q', filed: '2023-04-20' },
      { start: '2023-01-01', end: '2023-03-31', val: 5, form: '8-K', filed: '2023-04-01' }, { start: '2023-04-01', end: '2023-06-30', val: null, form: '10-Q', filed: '2023-08-01' }] } },
    LongTermDebtNoncurrent: { units: { USD: [{ end: '2023-03-31', val: 70, form: '10-Q', filed: '2023-05-01' }] } },
    LongTermDebtCurrent: { units: { USD: [{ end: '2023-03-31', val: 30, form: '10-Q', filed: '2023-05-03' }] } } } } };
  const X = extract(raw);
  assert.deepEqual(X.flows.rev, [{ s: '2023-01-01', e: '2023-03-31', v: 90, f: '2023-04-20' }]); // the first report, not the later one, and not the 8-K
  assert.deepEqual(X.inst.debt, [{ e: '2023-03-31', v: 100, f: '2023-05-03' }]); // known from the later of the two filings
});

test('fetching: company must match, contact is required, the address and identity are right, failures are reported', async () => {
  const reply = (body, ok = true, status = 200) => async (url, init) => { reply.seen = { url, ua: init.headers['user-agent'] }; return { ok, status, text: async () => JSON.stringify(body) }; };
  const good = await fetchFacts('AAPL', { fetchImpl: reply(apple), contact: 'me@example.com' });
  assert.equal(good.ok, true); assert.equal(reply.seen.url, 'https://data.sec.gov/api/xbrl/companyfacts/CIK0000320193.json'); assert.match(reply.seen.ua, /me@example\.com/);
  assert.match(good.sha, /^[0-9a-f]{16}$/); assert.equal(good.latestFiled, '2026-07-31');
  assert.equal((await fetchFacts('AAPL', { fetchImpl: reply(apple) })).issue, 'NO_SEC_CONTACT');
  assert.match((await fetchFacts('MSFT', { fetchImpl: reply(apple), contact: 'x' })).issue, /^NAME_MISMATCH/); // right shape, wrong company
  assert.equal((await fetchFacts('NOPE', { fetchImpl: reply(apple), contact: 'x' })).issue, 'UNKNOWN_SYMBOL');
  assert.equal((await fetchFacts('AAPL', { fetchImpl: reply({}, false, 429), contact: 'x' })).issue, 'HTTP_429');
  assert.equal((await fetchFacts('AAPL', { fetchImpl: async () => { throw new Error('down'); }, contact: 'x' })).issue, 'NETWORK_OR_BAD_REPLY');
  assert.equal((await fetchFacts('AAPL', { fetchImpl: reply({ entityName: 'Apple Inc.', facts: { 'us-gaap': {} } }), contact: 'x' })).issue, 'NO_USABLE_FACTS');
});

test('every company in the share list has a number, and the table has nothing extra', async () => {
  const { UNIVERSE, isUK } = await import('../src/shadow.js');
  const us = UNIVERSE.filter(u => !isUK(u[0])).map(u => u[0]);
  assert.ok(Object.keys(COMPANIES).every(s => us.includes(s)), 'the hand checked table holds only US shares in the list'); // London shares have no SEC accounts
  const { namePattern } = await import('../src/edgar.js'); // every other US share gets its number from the SEC ticker list and is checked by the first distinctive word of its name
  for (const [s, name] of UNIVERSE.filter(u => us.includes(u[0]) && !COMPANIES[u[0]])) assert.ok(namePattern(s, name).source.length >= 2, s + ' has a usable name check');
  assert.ok(namePattern('MCO', 'Moodys').test('moody s corp') && namePattern('ORLY', 'OReilly Automotive').test('o reilly automotive, inc.') && namePattern('SPGI', 'S and P Global').test('s&p global inc.')
    && namePattern('TMUS', 'T Mobile US').test('t-mobile us, inc.') && namePattern('MMM', '3M').test('3m co') && !namePattern('F', 'Ford Motor').test('general motors'));
  assert.ok(Object.values(COMPANIES).every(([cik, re]) => Number.isInteger(cik) && re instanceof RegExp));
});

test('52 and 53 week fiscal years (12, 12, 12 and 16 week quarters) still make four quarters and a trailing year', () => {
  const p = (s, e, v, f) => ({ s, e, v, f });
  const series = [p('2024-09-02', '2024-11-24', 10, '2024-12-19'), p('2024-09-02', '2025-02-16', 20, '2025-03-13'), p('2024-09-02', '2025-05-11', 30, '2025-06-05'), p('2024-09-02', '2025-08-31', 50, '2025-10-02')];
  const q = quarters(series);
  assert.deepEqual(q.map(x => x.v), [10, 10, 10, 20]);
  assert.equal(ttm(q, '2025-10-03'), 50); assert.equal(ttm(q, '2025-10-02'), null); // the year is known only after the annual report is filed
});
