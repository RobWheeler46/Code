import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as E from '../src/engine.js';
import * as Shadow from '../src/shadow.js';
import { fetchEarnings } from '../src/edgar.js';
import { earningsDates, expectedNext, eventGate } from '../src/events.js';
import { council, seal } from '../src/council.js';

const raw = { name: 'Apple Inc.', filings: { recent: {
  form: ['8-K', '10-Q', '8-K', '8-K', '8-K'], filingDate: ['2026-07-30', '2026-08-01', '2026-05-01', '2026-04-10', '2025-10-30'], items: ['2.02,9.01', '', '2.02', '5.02', '2.02,9.01'] } } };

test('only results announcements count: 8-K item 2.02, not other 8-Ks or quarterly reports', () => {
  assert.deepEqual(earningsDates(raw), ['2025-10-30', '2026-05-01', '2026-07-30']); assert.deepEqual(earningsDates({}), []);
});

test('the next results date is last year plus 364 days, and nothing is guessed without a year of history', () => {
  const d = ['2025-10-30', '2026-01-29', '2026-05-01', '2026-07-30'];
  assert.equal(expectedNext(d, '2026-10-30'), '2026-10-29'); // 2025-10-30 + 364
  assert.equal(expectedNext(['2026-07-30'], '2026-10-30'), null); // one date: no basis
  assert.equal(expectedNext(d, '2028-01-01'), null); // list far out of date
});

test('the gate blocks when results are close, passes when far, and says unknown when it cannot tell', () => {
  const d = ['2025-10-30', '2026-01-29', '2026-05-01', '2026-07-30'];
  assert.deepEqual([eventGate(d, '2026-10-20').checked, eventGate(d, '2026-10-20').vetoed], [true, true]); // 9 days ahead
  assert.equal(eventGate(d, '2026-10-30').vetoed, true); // the day after the estimate still counts
  assert.equal(eventGate(d, '2026-09-01').vetoed, false); // two months away
  assert.deepEqual([eventGate(undefined, '2026-10-20').checked, eventGate([], '2026-10-20').vetoed], [false, false]);
  assert.equal(eventGate(['2026-07-30'], '2026-10-20').checked, false); // not enough history is unchecked, not clear
});

test('fetching dates refuses a wrong company, a missing contact and an empty list', async () => {
  const ok = body => ({ fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify(body) }), contact: 'x@y.z' });
  assert.equal((await fetchEarnings('AAPL', ok(raw))).dates.length, 3);
  assert.match((await fetchEarnings('AAPL', ok({ ...raw, name: 'Other Corp' }))).issue, /NAME_MISMATCH/);
  for (const [sym, name] of [['MSFT', 'MICROSOFT CORP'], ['V', 'VISA INC.'], ['COST', 'COSTCO WHOLESALE CORP /NEW'], ['GS', 'GOLDMAN SACHS GROUP INC']]) assert.equal((await fetchEarnings(sym, ok({ ...raw, name }))).ok, true, name + ' (letters s in a real name must not break the match)');
  assert.equal((await fetchEarnings('AAPL', ok({ name: 'Apple', filings: { recent: { form: [], filingDate: [], items: [] } } }))).issue, 'NO_EARNINGS_FILINGS');
  assert.equal((await fetchEarnings('AAPL', { fetchImpl: async () => { throw new Error('x'); } })).issue, 'NO_SEC_CONTACT');
});

test('stored earnings dates feed the council: a share with close results is blocked, others stay unverified', () => {
  const db = new DatabaseSync(':memory:'); Shadow.init(db); assert.equal(Shadow.eventDates(db).size, 0);
  db.prepare('insert into shadow_events values(?,?,?)').run('AAPL', '2026-10-01T00:00:00Z', JSON.stringify(['2025-10-30', '2026-01-29']));
  assert.deepEqual(Shadow.eventDates(db).get('AAPL'), ['2025-10-30', '2026-01-29']);
  const D = { ...E.genData(7, null), total: E.TOTAL }, c = council(D, undefined, undefined, new Map([['RVE', ['2025-01-01', '2025-04-01', '2025-07-01', '2025-10-01', '2026-01-01']]]));
  assert.ok(c.rows.every(r => r.events), 'every row carries its event gate'); assert.ok(c.rows.every(r => !r.events.checked || r.symbol === 'RVE'));
  assert.equal(c.gates[1].checked, c.rows.some(r => r.symbol === 'RVE'));
  assert.equal(seal(new DatabaseSync(':memory:'), c), c.rows.length);
});

test('a failed fetch is remembered with its reason and shown, and a later success clears it', async () => {
  const db = new DatabaseSync(':memory:'); Shadow.init(db);
  const bad = async () => ({ ok: true, text: async () => JSON.stringify({ name: 'Wrong Co', filings: { recent: { form: [], filingDate: [], items: [] } } }) });
  const r = await Shadow.refreshEvents(db, { edgarFetch: bad, contact: 'x@y.z', now: 1e12 });
  assert.ok(r.failed.length > 0 && r.fetched === 0); assert.match(Shadow.eventIssues(db).get('AAPL'), /NAME_MISMATCH/);
  const good = async () => ({ ok: true, text: async () => JSON.stringify(raw) });
  await Shadow.refreshEvents(db, { edgarFetch: good, contact: 'x@y.z', now: 1e12 }); assert.equal(Shadow.eventIssues(db).get('AAPL'), undefined);
});

test('the SEC ticker list gives company numbers to shares outside the hand checked table, once a day, and a share it does not list says so', async () => {
  const { fetchTickerList } = await import('../src/edgar.js');
  const list = { 0: { cik_str: 1234, ticker: 'NEWC', title: 'New Company Inc' }, 1: { cik_str: 77, ticker: 'zzz', title: 'Zed' } };
  const ok = await fetchTickerList({ contact: 'me@example.com', fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify(list) }) });
  assert.equal(ok.ok, true); assert.deepEqual(ok.map.get('NEWC'), { cik: 1234, title: 'New Company Inc' }); assert.equal(ok.map.get('ZZZ').cik, 77, 'tickers are matched in capitals');
  assert.equal((await fetchTickerList({ contact: '' })).issue, 'NO_SEC_CONTACT'); assert.equal((await fetchTickerList({ contact: 'x@y.z', fetchImpl: async () => ({ ok: false, status: 429 }) })).issue, 'HTTP_429');
  assert.equal((await fetchTickerList({ contact: 'x@y.z', fetchImpl: async () => ({ ok: true, text: async () => '{}' }) })).issue, 'BAD_LIST');
});
