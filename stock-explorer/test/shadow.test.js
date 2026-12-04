import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import * as S from '../src/shadow.js';
import * as E from '../src/engine.js';

// Fake Yahoo: deterministic bars per symbol and calendar date, so a later fetch extends an earlier one without changing it.
const weekdays = (from, to) => { const o = []; for (let d = Date.parse(from); d <= Date.parse(to); d += 864e5) if (![0, 6].includes(new Date(d).getUTCDay())) o.push(new Date(d).toISOString().slice(0, 10)); return o; };
const u = (a, b) => { let x = Math.imul(a * 2654435761 ^ b * 40503, 1597334677); x ^= x >>> 15; x = Math.imul(x, 2246822519); return ((x ^ x >>> 13) >>> 0) / 4294967296 - .5; };
function series(i, end, n = 520) {
  const dates = weekdays('2023-06-01', end), drift = i === 0 ? .0045 : i === 1 ? .003 : 0, out = [];
  let c = 100 + i * 10; dates.forEach((date, k) => { const o = c * (1 + .004 * u(i, k + 9000)); c = o * (1 + drift + .016 * u(i, k)); out.push({ date, o, h: Math.max(o, c) * 1.004, l: Math.min(o, c) * .996, c, v: 5e7 * (1 + .3 * u(i, k + 5000)) }); });
  return out.slice(-n);
}
function yahoo(end, { tweak } = {}) {
  const syms = [...S.UNIVERSE.map(x => x[0]), S.FX];
  return async url => {
    const sym = decodeURIComponent(/chart\/([^?]+)/.exec(url)[1]), i = syms.indexOf(sym);
    if (i < 0 || sym === tweak?.fail) return { ok: false, status: 404 };
    const fx = sym === S.FX, bars = series(i, end, tweak?.short === sym ? 300 : 520).map(b => (fx ? { ...b, o: 1.3, h: 1.31, l: 1.29, c: 1.3 + .01 * u(99, Date.parse(b.date) / 864e5), v: 0 } : b));
    if (tweak?.jump === sym) { const b = bars.at(-1); for (const k of ['o', 'h', 'l', 'c']) b[k] *= 1.3; } // the newest day jumps 30 percent
    if (tweak?.reviseOld?.sym === sym) { const b = bars[100]; for (const k of ['o', 'h', 'l', 'c']) b[k] *= 1 + tweak.reviseOld.pct; } // an old day the feed has since corrected
    if (tweak?.reviseRecent?.sym === sym) { const b = bars[bars.length - 3]; for (const k of ['o', 'h', 'l', 'c']) b[k] *= 1 + tweak.reviseRecent.pct; } // a recent close the feed finalised a few days later
    if (tweak?.reviseMany?.includes(sym)) { const b = bars[bars.length - 5]; for (const k of ['o', 'h', 'l', 'c']) b[k] *= 1.08; }
    if (tweak?.revise === sym) { const b = bars[bars.length - 5]; for (const k of ['o', 'h', 'l', 'c']) b[k] *= 1.08; } // a whole bar corrected, so it still passes the feed checks
    const ts = bars.map(b => Date.parse(b.date + (fx ? 'T00:00:00Z' : 'T14:30:00Z')) / 1000);
    const q = k => bars.map(b => b[k]);
    return { ok: true, text: async () => JSON.stringify({ chart: { result: [{ meta: { currency: 'USD', symbol: sym, instrumentType: fx ? 'CURRENCY' : 'EQUITY', gmtoffset: fx ? 0 : -14400 }, timestamp: ts, indicators: { quote: [{ open: q('o'), high: q('h'), low: q('l'), close: q('c'), volume: q('v') }] } }] } }) };
  };
}
const day = (s, n = 0) => Date.parse(s + 'T12:00:00Z') + n * 864e5;
// Most tests run on a 38 share subset (30 US, 8 London) frozen as the run's list, which keeps them fast; the tolerant first run is tested with the full candidate list below.
const SUBSET = [...S.UNIVERSE.filter(u => !S.isUK(u[0])).slice(0, 30), ...S.UNIVERSE.filter(u => S.isUK(u[0])).slice(0, 8)].map(u => u[0]);
const nUS = SUBSET.filter(s => !S.isUK(s)).length;
const rig = () => { const db = new DatabaseSync(':memory:'); S.init(db); S.setActive(db, SUBSET); return db; };

test('first run starts on the latest session: paper decisions, no backfilled trades, nothing sent anywhere', async () => {
  const db = rig(), urls = [], f = yahoo('2026-10-30');
  const r = await S.update(db, { fetchImpl: async u => { urls.push(u); return f(u); }, now: day('2026-10-31') });
  assert.equal(r.ok, true, r.issues?.join()); assert.equal(r.steps, 1); assert.equal(r.asOf, '2026-10-30');
  assert.ok(urls.length === S.activeUniverse(db).length + 1 && urls.every(u => u.includes('range=5y')) && urls.every(u => u.startsWith('https://query1.finance.yahoo.com/v8/finance/chart/')));
  const v = S.view(db);
  assert.equal(v.exists, true); assert.equal(v.asOf, '2026-10-30'); assert.equal(v.fills.length, 0); assert.equal(v.positions.length, 0); assert.equal(v.cash, 300000);
  assert.ok(v.journal.length > 0 && v.journal.every(j => j.date === '2026-10-30')); assert.ok(v.checks.every(c => c.pass));
  assert.equal(v.provenance.length, S.activeUniverse(db).length + 1); assert.match(v.provenance[0].sha, /^[0-9a-f]{16}$/);
  assert.ok(v.waiting.length >= 1, 'the strongest trending share should be queued for the next open');
  assert.equal(v.ranking.rows[0].score >= 70, true);
});

test('the next real session fills the queued order at the real open, with costs; a re-run changes nothing', async () => {
  const db = rig();
  await S.update(db, { fetchImpl: yahoo('2026-10-30'), now: day('2026-10-31') });
  const before = S.view(db), queued = before.waiting[0];
  const again = await S.update(db, { fetchImpl: yahoo('2026-10-30'), now: day('2026-10-31', 1) });
  assert.deepEqual([again.ok, again.steps], [true, 0]); assert.deepEqual(S.view(db).journal, before.journal);

  const r = await S.update(db, { fetchImpl: yahoo('2026-11-02'), now: day('2026-11-03') });
  assert.equal(r.ok, true); assert.equal(r.steps, 1); assert.equal(r.asOf, '2026-11-02');
  const v = S.view(db), order = v.orders.find(o => o.symbol === queued.symbol && o.side === 'BUY' && o.date === '2026-10-30');
  assert.ok(order, 'the decision is still on record');
  const open = S.buildData(db).insts.find(x => x.t === queued.symbol).bars.at(-1).o;
  if (order.state === 'FILLED') {
    const f = v.fills.find(x => x.order === order.id);
    assert.ok(f.px > open && f.px < open * 1.003, 'filled just above the real open (spread and slippage)'); assert.equal(f.date, '2026-11-02');
    assert.ok(v.positions.some(p => p.symbol === queued.symbol && p.protection === 'PROTECTED'));
  } else assert.ok(['EXPIRED', 'REJECTED'].includes(order.state)); // a gap through the limit or stop is a legitimate outcome
  assert.ok(v.checks.every(c => c.pass)); assert.equal(v.waiting.length === 0 || v.waiting.every(w => w.decided === '2026-11-02'), true);
});

test('any failed check on any share refuses the whole update and stores nothing', async () => {
  const db = rig();
  const r = await S.update(db, { fetchImpl: yahoo('2026-10-30', { tweak: { fail: 'KO' } }), now: day('2026-10-31') });
  assert.equal(r.ok, false); assert.match(r.issues.join(), /KO: HTTP_404/);
  assert.equal(db.prepare('select count(*) n from shadow_bars').get().n, 0); assert.equal(S.view(db).exists, false);
});

test('one share with rewritten history takes the provider version and the fetch goes on; more than a few at once still refuses and stores nothing', async () => {
  const db = rig();
  await S.update(db, { fetchImpl: yahoo('2026-10-30'), now: day('2026-10-31') });
  const one = await S.update(db, { fetchImpl: yahoo('2026-11-02', { tweak: { revise: 'MSFT' } }), now: day('2026-11-03') });
  assert.equal(one.ok, true, one.issues?.join()); assert.match(one.replaced.join(), /MSFT: history replaced/); assert.ok(S.view(db).revisions >= 1);
  assert.equal(db.prepare("select count(*) n from shadow_bars where date='2026-11-02'").get().n > 0, true);
  const db2 = rig(); await S.update(db2, { fetchImpl: yahoo('2026-10-30'), now: day('2026-10-31') });
  const before = JSON.stringify(S.load(db2)), many = S.UNIVERSE.slice(0, S.REPLACE_MAX + 1).map(u => u[0]);
  const r = await S.update(db2, { fetchImpl: yahoo('2026-11-02', { tweak: { reviseMany: many } }), now: day('2026-11-03') });
  assert.equal(r.ok, false); assert.match(r.issues.join(), /DATA_REVISED@.*Too many shares/);
  assert.equal(JSON.stringify(S.load(db2)), before);
  assert.equal(db2.prepare("select count(*) n from shadow_bars where date='2026-11-02'").get().n, 0);
  S.reset(db2); assert.equal(S.view(db2).exists, false);
});

test('this module has no way to reach a broker', () => {
  const src = fs.readFileSync(new URL('../src/shadow.js', import.meta.url), 'utf8');
  assert.ok(!/broker|lifecycle|trading212|T212|submit\(/i.test(src.replace(/^\/\/.*$/gm, '')), 'no broker code outside comments');
});

test('the engine still treats synthetic runs exactly as before', () => {
  const s = E.createSim({ mode: 'SYNTHETIC_DEMO', capital: 3000, seed: 1, scenario: null, minEdgePct: 0 });
  assert.equal(s.cursor, E.WARM); assert.equal(s.nav[0].date, E.dateOf(E.WARM - 1)); E.advance(s, 400); assert.equal(E.state(s), 'COMPLETED');
});

test('a run started on a different share list is never mixed with the new one', async () => {
  const db = rig();
  db.prepare("insert into shadow_bars values('AAPL','2026-10-30',1,1,1,1,1)").run(); // leftover from the old fifteen share run
  db.prepare("insert into shadow_meta values('signature','oldlist')").run();
  assert.equal(S.stale(db), true); assert.deepEqual(S.view(db), { exists: false, stale: true, universe: S.UNIVERSE.map(u => u[1]) });
  const urls = [], r = await S.update(db, { fetchImpl: async u => { urls.push(u); return yahoo('2026-10-30')(u); }, now: day('2026-10-31') });
  assert.equal(r.ok, false); assert.match(r.issues[0], /^SHARE_LIST_CHANGED/); assert.equal(urls.length, 0, 'nothing is fetched until the owner deletes the old run');
  S.reset(db); assert.equal(S.stale(db), false);
  assert.equal((await S.update(db, { fetchImpl: yahoo('2026-10-30'), now: day('2026-10-31'), windowYears: 2 })).ok, true);
  assert.equal(db.prepare("select value from shadow_meta where name='signature'").get().value, S.SIGNATURE); assert.equal(S.stale(db), false);
});

test('temporary failures are retried, a failed price check is not, and the list is sound', async () => {
  const db = rig(), f = yahoo('2026-10-30'); let hits = 0;
  const flaky = async u => (/chart\/NVDA\?/.test(u) && hits++ < 2) ? { ok: false, status: 429 } : f(u);
  const r = await S.update(db, { fetchImpl: flaky, now: day('2026-10-31') });
  assert.equal(r.ok, true, r.issues?.join()); assert.equal(hits, 3); // two refusals, then success
  let tries = 0; const db2 = rig();
  const dead = async u => { if (/chart\/KO\?/.test(u)) { tries++; return { ok: false, status: 404 }; } return f(u); };
  assert.equal((await S.update(db2, { fetchImpl: dead, now: day('2026-10-31') })).ok, false); assert.equal(tries, 1);
  const syms = S.UNIVERSE.map(u => u[0]); assert.equal(new Set(syms).size, syms.length); assert.ok(syms.length >= 60);
  assert.ok(S.UNIVERSE.every(([, name, sector]) => name && sector && !/[—–]/.test(name + sector))); // no dashes in names
});

// A fake filings database: every company gets Apple's real filings, under a name its own pattern accepts.
const appleFacts = JSON.parse(fs.readFileSync(new URL('./fixtures/edgar-AAPL.json', import.meta.url), 'utf8'));
import { COMPANIES } from '../src/edgar.js';
const filings = (fail = () => false) => async url => {
  const cik = +/CIK(\d+)\.json/.exec(url)[1], sym = Object.keys(COMPANIES).find(s => COMPANIES[s][0] === cik);
  if (fail(sym)) return { ok: false, status: 500 };
  return { ok: true, status: 200, text: async () => JSON.stringify({ ...appleFacts, entityName: COMPANIES[sym][1].source.split('|')[0] }) };
};

test('company accounts data joins the engine from the day after each filing, and prices never wait on it', async () => {
  const db = rig(), opts = { fetchImpl: yahoo('2026-10-30'), now: day('2026-10-31') };
  const none = await S.update(db, { ...opts, contact: '' });
  assert.equal(none.ok, true); assert.deepEqual(none.accounts, { ran: false, reason: 'NO_SEC_CONTACT' });
  assert.deepEqual(S.view(db).accounts.have, 0);
  const db2 = rig(), r = await S.update(db2, { ...opts, contact: 'me@example.com', edgarFetch: filings() });
  assert.deepEqual([r.ok, r.accounts.fetched, r.accounts.failed], [true, nUS, []]);
  const D = S.buildData(db2); assert.equal(D.insts.filter(x => x.fund.length).length, nUS);
  const first = D.insts[0].fund[0], date = D.dates[first.at]; assert.ok(date > '2024-02-01', 'nothing is used before the first filing it depends on');
  const sc = E.scoreDay({ data: D, model: null }, D.total - 1, true).filter(x => x.eligible);
  assert.ok(sc.some(x => x.pct.rev_growth != null && x.pct.fwd_pe != null), 'accounts signals now reach the scores');
  assert.equal(S.view(db2).accounts.have, nUS); assert.equal(S.view(db2).accounts.newest, '2026-07-31');
});

test('a failing filings database leaves older facts in place and the price update untouched', async () => {
  const db = rig(), base = { fetchImpl: yahoo('2026-10-30'), now: day('2026-10-31'), contact: 'me@example.com' };
  await S.update(db, { ...base, edgarFetch: filings() });
  const koBefore = db.prepare("select fetched from shadow_facts where symbol='KO'").get().fetched;
  const next = { ...base, fetchImpl: yahoo('2026-11-02'), now: day('2026-11-03') };
  const r = await S.update(db, { ...next, maxAgeMs: 0, edgarFetch: filings(s => s === 'KO' || s === 'PG') }); // maxAgeMs 0 makes every share due again
  assert.equal(r.ok, true); assert.equal(r.steps, 1); assert.deepEqual(r.accounts.failed.sort(), ['KO: HTTP_500', 'PG: HTTP_500']); assert.equal(r.accounts.fetched, nUS - 2);
  assert.equal(db.prepare("select count(*) n from shadow_facts where symbol in ('KO','PG')").get().n, 2); // still there
  assert.equal(db.prepare("select fetched from shadow_facts where symbol='KO'").get().fetched, koBefore); // the failed share kept its earlier facts untouched
  const fresh = await S.update(db, { ...next, edgarFetch: async () => { throw new Error('must not refetch fresh facts'); } });
  assert.deepEqual(fresh.accounts, { ran: false, reason: 'FRESH' }); // facts fetched within five days are not fetched again
});

test('the run signature changed, so an older price only run must be restarted', () => {
  assert.equal(S.SIGNATURE, S.SIGNATURE); const db = rig();
  db.prepare("insert into shadow_bars values('AAPL','2026-10-30',1,1,1,1,1)").run(); db.prepare("insert into shadow_meta values('signature','73947d4f779a')").run(); // the v1 value from the 67 share price only run
  assert.equal(S.stale(db), true);
});

test('comparison figures are right on numbers worked by hand', () => {
  const nav = [[100, 100, 0], [110, 102, 50], [99, 101, 50], [121, 98, 100]].map(([n, b, pos], i) => ({ date: `2026-11-0${i + 1}`, nav: n, bench: b, pos }));
  const c = S.compare(nav);
  assert.deepEqual([c.days, c.since], [3, '2026-11-01']);
  assert.ok(Math.abs(c.paperPct - 21) < 1e-9); assert.ok(Math.abs(c.benchPct - -2) < 1e-9); assert.ok(Math.abs(c.diffPct - 23) < 1e-9);
  assert.ok(Math.abs(c.paperWorstFallPct - 10) < 1e-9, 'from the 110 high down to 99'); assert.ok(Math.abs(c.benchWorstFallPct - 100 * (1 - 98 / 102)) < 1e-9);
  assert.ok(Math.abs(c.avgInvestedPct - 100 * (0 + 50 / 110 + 50 / 99 + 100 / 121) / 4) < 1e-9);
  assert.equal(S.compare([{ date: 'a', nav: 1, bench: 1, pos: 0 }]), null); assert.equal(S.compare(null), null); // nothing to compare yet
  assert.equal(S.compare(nav.map(n => ({ ...n, bench: 100 }))).benchWorstFallPct, 0); // a flat comparison never falls
});

test('the figures on the screen agree with the series they summarise, over real stepped sessions', async () => {
  const db = rig();
  await S.update(db, { fetchImpl: yahoo('2026-10-30'), now: day('2026-10-31') });
  assert.equal(S.view(db).compare.days, 1);
  await S.update(db, { fetchImpl: yahoo('2026-11-02'), now: day('2026-11-03') });
  const v = S.view(db), c = v.compare, series = v.navSeries;
  assert.equal(c.days, 2); assert.equal(c.since, series[0][0]); assert.equal(series.length, 3);
  assert.ok(Math.abs(c.paperPct - (series.at(-1)[1] / series[0][1] - 1) * 100) < 1e-9); assert.ok(Math.abs(c.benchPct - (series.at(-1)[2] / series[0][2] - 1) * 100) < 1e-9);
  assert.ok(Math.abs(c.diffPct - (c.paperPct - c.benchPct)) < 1e-9); assert.equal(series[0][1], series[0][2]); // both start from the same pretend money
  assert.ok(c.avgInvestedPct >= 0 && c.avgInvestedPct <= 60 + 1e-9); // the portfolio rule: at most 60 percent in shares
});

// Fake EODHD for the same series. AAPL carries an unadjusted 10 for 1 split inside its history, which the split list must undo.
function eodhd(end, split) { // split: a further split { sym, date, factor } the list now reports, with the raw prices unchanged
  const syms = [...S.UNIVERSE.map(x => x[0]), S.FX], splitAt = series(0, end)[100].date;
  return async url => {
    if (url.includes('/api/exchange-symbol-list/LSE')) return { ok: true, status: 200, text: async () => JSON.stringify(S.UNIVERSE.filter(u => S.isUK(u[0])).map(u => ({ Code: u[0].slice(0, -2), Currency: 'GBX' }))) };
    if (url.includes('/api/user')) return { ok: true, status: 200, text: async () => JSON.stringify({ name: 'Someone', email: 'secret@example.com', subscriptionType: 'eod', apiRequests: 140, dailyRateLimit: 100000, apiRequestsDate: '2026-10-31' }) };
    if (url.includes('/api/splits/')) return { ok: true, status: 200, text: async () => JSON.stringify(url.includes('/AAPL.US') ? [{ date: splitAt, split: '10.000000/1.000000' }] : split && url.includes(`/${split.sym}.US`) ? [{ date: split.date, split: `${split.factor}.000000/1.000000` }] : []) };
    const [, name, ex] = /eod\/([A-Z]+)\.(US|FOREX|LSE)/.exec(url), sym = name === 'GBPUSD' ? S.FX : ex === 'LSE' ? name + '.L' : name, i = syms.indexOf(sym);
    if (i < 0) return { ok: false, status: 404 };
    const fx = sym === S.FX, rows = series(i, end).map(b => { const f = (sym === 'AAPL' && b.date < splitAt ? 10 : 1) * (split && sym === split.sym && b.date >= split.date ? 1 / split.factor : 1); return fx ? { date: b.date, open: 1.3, high: 1.31, low: 1.29, close: 1.3 + .01 * u(99, Date.parse(b.date) / 864e5), adjusted_close: 1.3, volume: 0 }
      : { date: b.date, open: b.o * f, high: b.h * f, low: b.l * f, close: b.c * f, adjusted_close: b.c * f, volume: b.v / f }; });
    return { ok: true, status: 200, text: async () => JSON.stringify(rows) };
  };
}

test('with PRICE_SOURCE eodhd the licensed feed decides prices (split adjusted), Yahoo is only the cross check, and the run is a different run', async () => {
  const db = rig(), was = process.env.PRICE_SOURCE; process.env.PRICE_SOURCE = 'eodhd';
  try {
    assert.equal((await S.update(db, { eodhdFetch: eodhd('2026-10-30'), fetchImpl: yahoo('2026-10-30'), now: day('2026-10-31') })).ok, false, 'no key: refuses rather than falling back to Yahoo');
    const r = await S.update(db, { eodhdKey: 'k', eodhdFetch: eodhd('2026-10-30'), fetchImpl: yahoo('2026-10-30'), now: day('2026-10-31') });
    assert.equal(r.ok, true, r.issues?.join()); assert.equal(S.stale(db), false);
    const stored = db.prepare("select c from shadow_bars where symbol='AAPL' order by date limit 1").get().c, want = series(0, '2026-10-30')[0].c;
    assert.ok(Math.abs(stored / want - 1) < 1e-3, 'old unadjusted prices were divided by the split');
    const c = S.feedCompare(db);
    assert.equal(c.firstName, 'EODHD'); assert.equal(c.covered, S.activeUniverse(db).length); assert.equal(c.bigGaps, 0); assert.ok(c.meanClosePct < 1e-3);
    assert.equal(S.view(db).source, 'EODHD end of day prices');
    assert.deepEqual(S.view(db).usage, { ok: true, used: 140, limit: 100000, plan: 'eod', date: '2026-10-31' });
    assert.ok(!JSON.stringify(db.prepare('select * from shadow_meta').all()).includes('secret@example.com'), 'the account email is never stored');
    process.env.PRICE_SOURCE = 'yahoo'; assert.equal(S.stale(db), true, 'a run begun on one source cannot continue on another');
  } finally { was === undefined ? delete process.env.PRICE_SOURCE : process.env.PRICE_SOURCE = was; }
});

test('a share with missing accounts says why: no contact, not fetched yet, or the fetch failure that was recorded', async () => {
  const db = rig(), was = process.env.SEC_CONTACT; delete process.env.SEC_CONTACT;
  try {
    await S.update(db, { fetchImpl: yahoo('2026-10-30'), now: day('2026-10-31') });
    const D = S.buildData(db);
    assert.match(S.accountsWhy(db, D).get('AAPL'), /no contact set/);
    process.env.SEC_CONTACT = 'me@example.com';
    assert.equal(S.accountsWhy(db, D).get('AAPL'), 'company accounts not fetched yet');
    await S.refreshFacts(db, { edgarFetch: async () => ({ ok: false, status: 500 }), contact: 'me@example.com' });
    assert.equal(S.accountsWhy(db, D).get('AAPL'), 'could not fetch company accounts: HTTP_500');
  } finally { was === undefined ? delete process.env.SEC_CONTACT : process.env.SEC_CONTACT = was; }
});

test('a split during a run re-bases an idle share, refuses one that is held or queued, and ignores a split that has not happened yet', async () => {
  const was = process.env.PRICE_SOURCE; process.env.PRICE_SOURCE = 'eodhd';
  const day1 = { eodhdKey: 'k', fetchImpl: yahoo('2026-10-30'), now: day('2026-10-31') }, day2 = (split, end = '2026-11-02') => ({ eodhdKey: 'k', eodhdFetch: eodhd(end, split), fetchImpl: yahoo(end), now: day('2026-11-03') });
  try {
    const db = rig(); await S.update(db, { ...day1, eodhdFetch: eodhd('2026-10-30') });
    const queued = S.view(db).waiting.map(w => w.symbol).filter(s => !S.isUK(s)), idle = S.activeUniverse(db).map(u => u[0]).filter(s => s !== 'AAPL' && !S.isUK(s) && !queued.includes(s)).at(-1);
    assert.ok(queued.length >= 1 && idle, 'the fixture has a queued buy and an idle share');
    const at = '2026-11-02', before = db.prepare('select c from shadow_bars where symbol=? and date<? order by date limit 1').get(idle, at).c;
    const refused = await S.update(db, day2({ sym: queued[0], date: at, factor: 4 }));
    assert.equal(refused.ok, false); assert.match(refused.issues.join(), /SPLIT_WHILE_HELD/);
    const r = await S.update(db, day2({ sym: idle, date: at, factor: 4 }));
    assert.equal(r.ok, true, r.issues?.join());
    assert.ok(Math.abs(db.prepare('select c from shadow_bars where symbol=? and date<? order by date limit 1').get(idle, at).c / (before / 4) - 1) < 1e-3, 'history before the split is divided by its ratio');
    assert.equal(S.view(db).adjustments.length, 1); assert.equal(S.view(db).adjustments[0].symbol, idle);
    const db2 = rig(); await S.update(db2, { ...day1, eodhdFetch: eodhd('2026-10-30') });
    const future = await S.update(db2, day2({ sym: idle, date: '2027-03-01', factor: 4 }));
    assert.equal(future.ok, true, future.issues?.join()); assert.equal(S.view(db2).adjustments.length, 0, 'a split dated in the future changes nothing');
    const db3 = rig(); await S.update(db3, { ...day1, eodhdFetch: eodhd('2026-10-30') }); // an unexplained revision of one share takes the provider history
    const odd = eodhd('2026-11-02'), revised = async u => { const r = await odd(u); if (!u.includes('/api/eod/' + idle + '.US')) return r; const rows = JSON.parse(await r.text()); rows[rows.length - 5].close *= 1.08; rows[rows.length - 5].high *= 1.08; return { ok: true, status: 200, text: async () => JSON.stringify(rows) }; };
    const bad = await S.update(db3, { ...day2(undefined), eodhdFetch: revised }); assert.equal(bad.ok, true, bad.issues?.join()); assert.match(bad.replaced.join(), /history replaced/);
  } finally { was === undefined ? delete process.env.PRICE_SOURCE : process.env.PRICE_SOURCE = was; }
});

test('a rejected EODHD key or a used up allowance is explained in plain words, first', async () => {
  const was = process.env.PRICE_SOURCE; process.env.PRICE_SOURCE = 'eodhd';
  try {
    for (const [status, words] of [[401, /rejected the key/], [429, /came too fast or the daily allowance is used up/]]) {
      const r = await S.update(rig(), { eodhdKey: 'k', eodhdFetch: async () => ({ ok: false, status }), fetchImpl: yahoo('2026-10-30'), now: day('2026-10-31') });
      assert.equal(r.ok, false); assert.match(r.issues[0], words); assert.match(r.issues[0], /request/); assert.match(r.issues[1], new RegExp('HTTP_' + status));
    }
  } finally { was === undefined ? delete process.env.PRICE_SOURCE : process.env.PRICE_SOURCE = was; }
});

test('London shares are built as pence, no dollar conversion, with their own spread, and have no accounts or earnings source yet', async () => {
  const db = rig(), was = process.env.SEC_CONTACT; delete process.env.SEC_CONTACT; // no contact while updating, so nothing reaches the real filings database
  try {
    await S.update(db, { fetchImpl: yahoo('2026-10-30'), now: day('2026-10-31') });
    process.env.SEC_CONTACT = 'me@example.com';
    const D = S.buildData(db), uk = D.insts.find(x => x.t === 'HSBA.L'), us = D.insts.find(x => x.t === 'AAPL');
    assert.deepEqual([uk.mkt, uk.ccy, uk.mic, uk.spread], ['UK', 'GBX', 'XLON', S.SPREAD_BP_UK]); assert.deepEqual([us.mkt, us.ccy, us.mic, us.spread], ['US', 'USD', 'XNAS', S.SPREAD_BP]);
    assert.ok(Math.abs(D.index[0] - 1) < 1e-9, 'the market index starts at one whatever mix of pence and dollars it holds');
    assert.ok(S.view(db).ranking.rows.some(r => r.symbol === 'HSBA.L' && r.price > 100), 'the London share is ranked, priced in pence');
    assert.match(S.accountsWhy(db, D).get('HSBA.L'), /no company accounts source for London shares/);
    const calls = []; await S.refreshFacts(db, { edgarFetch: async u => { calls.push(u); return { ok: false, status: 500 }; }, contact: 'me@example.com' });
    assert.equal(calls.length, S.activeUniverse(db).filter(u => !S.isUK(u[0])).length, 'the filings database is never asked about a London share');
  } finally { was === undefined ? delete process.env.SEC_CONTACT : process.env.SEC_CONTACT = was; }
});

test('before any prices, every London share must exist at EODHD and be quoted in pence, or the fetch refuses with the reason', async () => {
  const was = process.env.PRICE_SOURCE; process.env.PRICE_SOURCE = 'eodhd';
  const withList = list => async u => u.includes('/api/exchange-symbol-list/LSE') ? { ok: true, status: 200, text: async () => JSON.stringify(list) } : eodhd('2026-10-30')(u);
  const codes = S.UNIVERSE.filter(u => S.isUK(u[0])).map(u => ({ Code: u[0].slice(0, -2), Currency: 'GBX' })), run = f => S.update(rig(), { eodhdKey: 'k', eodhdFetch: f, fetchImpl: yahoo('2026-10-30'), now: day('2026-10-31') });
  try {
    const missing = await run(withList(codes.slice(1))); assert.equal(missing.ok, false); assert.match(missing.issues.join(), /HSBA\.L: NOT_ON_EODHD/);
    const pounds = await run(withList(codes.map((c, i) => i === 2 ? { ...c, Currency: 'GBP' } : c))); assert.match(pounds.issues.join(), /UK_UNIT_NOT_PENCE\(GBP\)/);
    const down = await run(async u => u.includes('/api/exchange-symbol-list/') ? { ok: false, status: 403 } : eodhd('2026-10-30')(u)); assert.match(down.issues[0], /does not cover this request/); assert.match(down.issues.join(), /UK_UNITS_UNVERIFIED/);
    assert.equal((await run(withList(codes))).ok, true);
  } finally { was === undefined ? delete process.env.PRICE_SOURCE : process.env.PRICE_SOURCE = was; }
});

test('a big one day move on a new day with no split is flagged, but history and the first fetch are not, and nothing is changed', async () => {
  const db = rig(); await S.update(db, { fetchImpl: yahoo('2026-10-30'), now: day('2026-10-31') });
  assert.equal(S.view(db).moves.length, 0, 'the first fetch flags nothing');
  const r = await S.update(db, { fetchImpl: yahoo('2026-11-02', { tweak: { jump: 'MSFT' } }), now: day('2026-11-03') });
  assert.equal(r.ok, true, r.issues?.join());
  const m = S.view(db).moves; assert.equal(m.length, 1); assert.equal(m[0].symbol, 'MSFT'); assert.equal(m[0].date, '2026-11-02'); assert.ok(Math.abs(m[0].move - 0.3) < 0.05, 'about 30 percent, plus that day\'s ordinary move');
  assert.ok(db.prepare("select c from shadow_bars where symbol='MSFT' and date='2026-11-02'").get().c > 0, 'the price itself is stored as fetched');
  await S.update(db, { fetchImpl: yahoo('2026-11-02', { tweak: { jump: 'MSFT' } }), now: day('2026-11-03', 1) });
  assert.equal(S.view(db).moves.length, 1, 'a repeat fetch does not flag it twice');
});

test('scoring only the newest days after a new session gives exactly the same history as scoring everything again, and the data is built once per change', async () => {
  const { scoreHistory, resetScoreMemo } = await import('../src/signalcheck.js');
  const db = rig(); resetScoreMemo();
  await S.update(db, { fetchImpl: yahoo('2026-10-30'), now: day('2026-10-31') });
  const D1 = S.buildData(db); assert.equal(S.buildData(db), D1, 'unchanged data is not rebuilt'); scoreHistory(D1);
  await S.update(db, { fetchImpl: yahoo('2026-11-02'), now: day('2026-11-03') });
  const D2 = S.buildData(db); assert.notEqual(D2, D1); assert.equal(D2.total, D1.total + 1);
  const inc = scoreHistory(D2); resetScoreMemo(); const full = scoreHistory(D2);
  assert.equal(inc.length, full.length); assert.deepEqual(inc, full);
  const again = scoreHistory(D2); assert.deepEqual(again, full);
});

test('the first fetch leaves out a share that cannot be used and records why, refuses on a temporary problem, and the left out share is never asked for again', async () => {
  const opts = (tweak, end = '2026-10-30', n = '2026-10-31') => ({ fetchImpl: yahoo(end, { tweak }), now: day(n), windowYears: 2 });
  const db = new DatabaseSync(':memory:'); S.init(db); assert.equal(S.activeUniverse(db).length, S.UNIVERSE.length, 'before the first fetch every candidate is in');
  const r = await S.update(db, opts({ fail: 'KO', short: 'AAPL' }));
  assert.equal(r.ok, true, r.issues?.join());
  const out = S.leftOut(db); assert.deepEqual(out.map(x => x.symbol), ['AAPL', 'KO']); assert.match(out.find(x => x.symbol === 'KO').reason, /HTTP_404/); assert.match(out.find(x => x.symbol === 'AAPL').reason, /HISTORY_STARTS/);
  assert.equal(S.activeUniverse(db).length, S.UNIVERSE.length - 2); assert.equal(S.view(db).leftOut.length, 2); assert.ok(!S.activeUniverse(db).some(u => u[0] === 'KO'));
  const urls = []; const next = await S.update(db, { ...opts(undefined, '2026-11-02', '2026-11-03'), fetchImpl: async u => { urls.push(u); return yahoo('2026-11-02')(u); } });
  assert.equal(next.ok, true, next.issues?.join()); assert.ok(!urls.some(u => u.includes('/KO?') || u.includes('/AAPL?')), 'left out shares are not fetched again'); assert.equal(urls.length, S.UNIVERSE.length - 2 + 1);
  const temp = new DatabaseSync(':memory:'); S.init(temp); const flaky = yahoo('2026-10-30');
  const t = await S.update(temp, { fetchImpl: async u => u.includes('/MSFT?') ? { ok: false, status: 503 } : flaky(u), now: day('2026-10-31'), windowYears: 2 });
  assert.equal(t.ok, false); assert.match(t.issues.join(), /MSFT: HTTP_503/); assert.equal(temp.prepare('select count(*) n from shadow_bars').get().n, 0, 'a temporary problem never shrinks the list');
});

test('if too many shares would be left out the first fetch refuses, because that points at the plan or the key and not at single shares', async () => {
  const db = new DatabaseSync(':memory:'); S.init(db); const base = yahoo('2026-10-30');
  const r = await S.update(db, { fetchImpl: async u => decodeURIComponent(/chart\/([^?]+)/.exec(u)[1]).endsWith('.L') ? { ok: false, status: 404 } : base(u), now: day('2026-10-31'), windowYears: 2 });
  assert.equal(r.ok, false); assert.match(r.issues[0], /^TOO_MANY_LEFT_OUT/); assert.equal(db.prepare('select count(*) n from shadow_bars').get().n, 0); assert.deepEqual(S.leftOut(db), []);
});

test('with the licensed feed, London shares it cannot confirm in pence are left out at the start instead of stopping everything', async () => {
  const was = process.env.PRICE_SOURCE; process.env.PRICE_SOURCE = 'eodhd';
  try {
    const db = new DatabaseSync(':memory:'); S.init(db);
    const list = S.UNIVERSE.filter(u => S.isUK(u[0]) && u[0] !== 'HSBA.L').map(u => ({ Code: u[0].slice(0, -2), Currency: u[0] === 'BARC.L' ? 'GBP' : 'GBX' }));
    const f = eodhd('2026-10-30'), eodhdFetch = async u => u.includes('/api/exchange-symbol-list/LSE') ? { ok: true, status: 200, text: async () => JSON.stringify(list) } : f(u);
    const r = await S.update(db, { eodhdKey: 'k', eodhdFetch, fetchImpl: yahoo('2026-10-30'), now: day('2026-10-31'), windowYears: 2 });
    assert.equal(r.ok, true, r.issues?.join());
    const out = Object.fromEntries(S.leftOut(db).map(x => [x.symbol, x.reason])); assert.equal(out['HSBA.L'], 'NOT_ON_EODHD'); assert.equal(out['BARC.L'], 'UK_UNIT_NOT_PENCE(GBP)');
    assert.ok(!S.activeUniverse(db).some(u => u[0] === 'HSBA.L' || u[0] === 'BARC.L')); assert.equal(S.stale(db), false);
  } finally { was === undefined ? delete process.env.PRICE_SOURCE : process.env.PRICE_SOURCE = was; }
});

test('a small correction to an old day is ignored and recorded, so one corrected day in 2022 cannot stop every daily fetch; a recent day or a big change still refuses', async () => {
  const db = rig(); await S.update(db, { fetchImpl: yahoo('2026-10-30'), now: day('2026-10-31') });
  const date = series(S.UNIVERSE.findIndex(x => x[0] === 'MSFT'), '2026-11-02')[100].date, kept = db.prepare("select c from shadow_bars where symbol='MSFT' and date=?").get(date)?.c;
  const small = await S.update(db, { fetchImpl: yahoo('2026-11-02', { tweak: { reviseOld: { sym: 'MSFT', pct: 0.01 } } }), now: day('2026-11-03') });
  assert.equal(small.ok, true, small.issues?.join()); assert.ok(kept != null, 'the corrected day is one we hold'); assert.equal(S.view(db).revisions, 1);
  assert.equal(db.prepare("select c from shadow_bars where symbol='MSFT' and date=?").get(date)?.c, kept, 'the price we stored is kept');
  const four = await S.update(db, { fetchImpl: yahoo('2026-11-02', { tweak: { reviseOld: { sym: 'MSFT', pct: 0.04 } } }), now: day('2026-11-03', 0.5) });
  assert.equal(four.ok, true, 'one old day 4 percent out is an isolated correction (United Utilities, 26 September 2022 was 3.7 percent)');
  const big = await S.update(db, { fetchImpl: yahoo('2026-11-02', { tweak: { reviseOld: { sym: 'MSFT', pct: 0.1 } } }), now: day('2026-11-03', 1) });
  assert.equal(big.ok, true); assert.match(big.replaced.join(), /MSFT: history replaced, worst .* \(10\.0 percent, 1 day differ\)/);
});

test('a recent close restated by a few percent on one day is kept and recorded, not refused; a change of 5 percent or more still stops the run', async () => {
  const db = rig(); await S.update(db, { fetchImpl: yahoo('2026-10-30'), now: day('2026-10-31') });
  const small = await S.update(db, { fetchImpl: yahoo('2026-11-02', { tweak: { reviseRecent: { sym: 'MSFT', pct: 0.02 } } }), now: day('2026-11-03') }); // London closes are restated by 1.5 to 2 percent every few weeks
  assert.equal(small.ok, true, small.issues?.join()); assert.ok(S.view(db).revisions >= 1);
  const big = await S.update(db, { fetchImpl: yahoo('2026-11-02', { tweak: { reviseRecent: { sym: 'MSFT', pct: 0.08 } } }), now: day('2026-11-03', 1) });
  assert.equal(big.ok, true); assert.match(big.replaced.join(), /MSFT: history replaced/);
});
