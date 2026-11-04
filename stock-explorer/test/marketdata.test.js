import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parse, fetchBars, crossCheck, SOURCE } from '../src/marketdata.js';

const NOW = Date.parse('2026-10-31T12:00:00Z'); // a Saturday: the last finished bar is Friday 30 October
const fixture = f => fs.readFileSync(new URL('./fixtures/' + f, import.meta.url), 'utf8');

// Synthetic Yahoo reply: n weekday bars ending on `end`, gently rising, 14:30 UTC timestamps.
function mk({ n = 300, end = '2026-10-30', currency = 'USD', type = 'EQUITY', off = 0, edit } = {}) {
  const ts = []; for (let d = Date.parse(end + 'T14:30:00Z'); ts.length < n; d -= 86400000) if (![0, 6].includes(new Date(d).getUTCDay())) ts.unshift(d / 1000);
  const q = { open: [], high: [], low: [], close: [], volume: [] };
  ts.forEach((_, i) => { const c = 100 + i * 0.1; q.open.push(c - 0.2); q.high.push(c + 1); q.low.push(c - 1); q.close.push(c); q.volume.push(1000); });
  const j = { chart: { result: [{ meta: { currency, symbol: 'TEST', instrumentType: type, gmtoffset: off }, timestamp: ts, indicators: { quote: [q] } }] } };
  edit?.(j.chart.result[0], q); return JSON.stringify(j);
}

test('clean data passes, with provenance', () => {
  const r = parse(mk(), { now: NOW });
  assert.equal(r.ok, true); assert.deepEqual(r.issues, []); assert.equal(r.asOf, '2026-10-30'); assert.equal(r.unit, 'USD'); assert.equal(r.source, SOURCE); assert.match(r.sha, /^[0-9a-f]{16}$/);
});

test('real Yahoo replies (saved 2026-10-31) parse: pence become GBX, exchange-local dates, no nulls', () => {
  const a = parse(fixture('yahoo-AAPL.json'), { now: NOW, minBars: 10 }), v = parse(fixture('yahoo-VOD.L.json'), { now: NOW, minBars: 10 });
  assert.equal(a.ok, true, a.issues.join()); assert.equal(v.ok, true, v.issues.join());
  assert.deepEqual([a.unit, v.unit, a.bars.length, a.asOf, v.asOf], ['USD', 'GBX', 23, '2026-10-30', '2026-10-30']);
  assert.ok(v.bars.at(-1).c > 50 && v.bars.at(-1).c < 500); // pence-sized, not pounds
  assert.equal(parse(fixture('yahoo-AAPL.json'), { now: NOW }).issues.join(), 'TOO_SHORT'); // a month is not enough history
});

test('the day in progress is dropped, not used', () => {
  const live = Date.parse('2026-10-30T16:00:00Z'); // Friday afternoon: Friday's bar is still forming
  const r = parse(mk(), { now: live });
  assert.equal(r.asOf, '2026-10-29'); assert.equal(r.ok, true);
});

test('null rows are skipped; bad shapes and unsupported things fail closed', () => {
  assert.equal(parse(mk({ edit: (_, q) => { q.close[50] = null; q.open[50] = null; } }), { now: NOW }).bars.length, 299);
  assert.deepEqual(parse('<html>', { now: NOW }).issues, ['BAD_JSON']);
  assert.deepEqual(parse('{"chart":{"result":null,"error":{"code":"Not Found"}}}', { now: NOW }).issues, ['NO_DATA']);
  assert.deepEqual(parse(mk({ currency: 'GBP' }), { now: NOW }).issues, ['UNSUPPORTED_CURRENCY']);
  assert.deepEqual(parse(mk({ type: 'ETF' }), { now: NOW }).issues, ['NOT_EQUITY']);
  assert.equal(parse(mk({ currency: 'GBp' }), { now: NOW }).unit, 'GBX');
});

test('stale, short, jumping, inconsistent and gappy data are each caught', () => {
  assert.ok(parse(mk({ end: '2026-10-20' }), { now: NOW }).issues.includes('STALE'));
  assert.ok(parse(mk({ n: 100 }), { now: NOW }).issues.includes('TOO_SHORT'));
  assert.ok(parse(mk({ edit: (_, q) => { q.close[200] *= 2; } }), { now: NOW }).issues.some(i => i.startsWith('JUMP@')));
  assert.ok(parse(mk({ edit: (_, q) => { q.high[100] = q.low[100] - 1; } }), { now: NOW }).issues.some(i => i.startsWith('OHLC@')));
  assert.ok(parse(mk({ edit: (_, q) => { q.close[10] = -1; } }), { now: NOW }).issues.some(i => i.startsWith('BAD_PRICE@')));
  assert.ok(parse(mk({ edit: r => { r.timestamp.splice(100, 12); Object.values(r.indicators.quote[0]).forEach(a => a.splice(100, 12)); } }), { now: NOW }).issues.some(i => i.startsWith('GAP@')));
  assert.ok(parse(mk({ edit: (_, q) => { q.volume.fill(0, -6); } }), { now: NOW }).issues.includes('NO_VOLUME'));
});

test('fetch failures are reported, never thrown', async () => {
  const f = impl => fetchBars('AAPL', { fetchImpl: impl, now: NOW });
  assert.deepEqual((await f(async () => ({ ok: false, status: 429 }))).issues, ['HTTP_429']);
  assert.deepEqual((await f(async () => { throw new Error('down'); })).issues, ['NETWORK']);
  assert.deepEqual((await f(async () => { throw Object.assign(new Error('x'), { name: 'AbortError' }); })).issues, ['TIMEOUT']);
  assert.deepEqual((await fetchBars('../etc', { fetchImpl: async () => { throw new Error('must not be called'); } })).issues, ['BAD_SYMBOL']);
  const ok = await f(async url => { assert.match(url, /\/v8\/finance\/chart\/AAPL\?range=2y&interval=1d$/); return { ok: true, text: async () => mk() }; });
  assert.equal(ok.ok, true); assert.equal(ok.fetchedAt, '2026-10-31T12:00:00.000Z');
});

test('cross-check against a broker price in the same unit', () => {
  const r = parse(mk(), { now: NOW }), last = r.bars.at(-1).c;
  assert.equal(crossCheck(r, last * 1.02).ok, true); assert.equal(crossCheck(r, last * 1.2).ok, false); assert.equal(crossCheck(r, 0).ok, false);
});
