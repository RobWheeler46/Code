import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { T212Demo, Executor } from '../src/broker.js';
import { Lifecycle } from '../src/lifecycle.js';
import { createFixture } from '../src/broker-fixture.js';
import * as Shadow from '../src/shadow.js';
import { AutoTrader } from '../src/autotrade.js';
import { check, verify, load, stored } from '../src/instruments.js';
import { UNIVERSE as ALL, isUK } from '../src/shadow.js';
const REAL = ALL.filter(u => !isUK(u[0])); // the broker check covers US shares only; London tickers are not verified yet
import { sameCompany, tickerFor, symbolFor } from '../src/instruments.js';

const inst = (symbol, o = {}) => ({ ticker: `${symbol}_US_EQ`, shortName: symbol, type: 'STOCK', currencyCode: 'USD', name: o.name ?? symbol, maxOpenQuantity: 1000, ...o });
const UNIVERSE = [['AAPL', 'Apple', 'Technology'], ['MSFT', 'Microsoft', 'Technology'], ['KO', 'Coca Cola', 'Consumer staples'], ['XOM', 'Exxon Mobil', 'Energy'], ['V', 'Visa', 'Financials'], ['PM', 'Philip Morris', 'Consumer staples']];

test('each share is checked for existence, stock type, dollars, short name and company name', () => {
  const list = [inst('AAPL', { name: 'Apple Inc' }), inst('MSFT', { name: 'Microsoft Corp' }), inst('KO', { type: 'ETF', name: 'Coca Cola Company' }), inst('XOM', { currencyCode: 'GBP', name: 'Exxon Mobil' }),
    inst('V', { shortName: 'VISA', name: 'Visa Inc' }), { ...inst('PM', { name: 'Totally Different Holdings' }) }, inst('XYZ'), { ...inst('AAPL'), ticker: 'AAPl_EQ' }];
  const r = Object.fromEntries(check(list, UNIVERSE.concat([['NVDA', 'Nvidia', 'Technology']])).map(x => [x.symbol, x]));
  assert.deepEqual([r.AAPL.ok, r.AAPL.issues], [true, []]); assert.deepEqual([r.MSFT.ok, r.MSFT.maxOpenQuantity], [true, 1000]);
  assert.deepEqual([r.KO.ok, r.KO.issues], [false, ['NOT_A_STOCK']]); assert.deepEqual([r.XOM.ok, r.XOM.issues], [false, ['NOT_QUOTED_IN_DOLLARS']]);
  assert.deepEqual([r.V.ok, r.V.issues], [true, ['SHORT_NAME_DIFFERS']]); // worth knowing, not a blocker
  assert.deepEqual([r.PM.ok, r.PM.issues], [false, ['COMPANY_NAME_DIFFERS']]); // the ticker exists but belongs to some other company
  assert.deepEqual([r.NVDA.ok, r.NVDA.issues], [false, ['NOT_FOUND']]);
  assert.deepEqual(r.AAPL.alternatives, ['AAPl_EQ']); // other listings of the same name are shown, never chosen automatically
});

function rig(list = [], status) {
  const fx = createFixture(), db = new DatabaseSync(':memory:'); fx.st.instruments = list; fx.st.instrumentsStatus = status; let t = Date.parse('2026-11-02T12:00:00Z'); Shadow.init(db);
  const adapter = new T212Demo({ key: 'K', secret: 'S', fetchImpl: fx.fetchImpl });
  return { ...fx, db, adapter, now: () => t, tick: ms => { t += ms; } };
}

test('verify asks the broker once, stores a verdict per share, and says what it found', async () => {
  const r = rig([inst('AAPL', { name: 'Apple Inc' }), inst('MSFT', { name: 'Microsoft Corp' }), inst('XOM', { currencyCode: 'GBP', name: 'Exxon Mobil' })]);
  const out = await verify({ db: r.db, adapter: r.adapter, universe: UNIVERSE.slice(0, 4), now: r.now });
  assert.deepEqual([out.ok, out.total, out.good], [true, 4, 2]); assert.deepEqual(out.problems.map(p => [p.symbol, p.issues[0]]), [['KO', 'NOT_FOUND'], ['XOM', 'NOT_QUOTED_IN_DOLLARS']]);
  assert.equal(load(r.db).get('AAPL').ok, true); assert.deepEqual(load(r.db).get('XOM').issues, ['NOT_QUOTED_IN_DOLLARS']);
  assert.deepEqual(stored(r.db).problems.map(p => p.symbol), ['KO', 'XOM']); assert.equal(stored(r.db).checked, '2026-11-02T12:00:00.000Z');
  assert.equal(r.st.posts, 0, 'a check never places anything');
});

test('the broker limit of one request per 50 seconds is respected, and a refused key is explained', async () => {
  const r = rig([inst('AAPL', { name: 'Apple' })]);
  assert.equal((await verify({ db: r.db, adapter: r.adapter, universe: UNIVERSE, now: r.now })).ok, true);
  const soon = await verify({ db: r.db, adapter: r.adapter, universe: UNIVERSE, now: r.now }); assert.deepEqual([soon.ok, soon.reason], [false, 'TOO_SOON']);
  assert.equal(r.st.seen.filter(s => s.url.endsWith('/metadata/instruments')).length, 1);
  const denied = rig([], 403), d = await verify({ db: denied.db, adapter: denied.adapter, universe: UNIVERSE, now: denied.now });
  assert.deepEqual([d.ok, d.reason], [false, 'HTTP_403']); assert.match(d.note, /metadata permission/); assert.equal(stored(denied.db), null); // nothing stored on failure
});

test('a share the broker list says is wrong is never bought automatically; one never checked is left to the certified list', async () => {
  const fx = createFixture(), db = new DatabaseSync(':memory:'); let t = Date.parse('2026-11-02T13:30:00Z'); Shadow.init(db);
  const ex = new Executor({ db, adapter: new T212Demo({ key: 'K', secret: 'S', fetchImpl: fx.fetchImpl }), capabilities: new Set(['LIMIT:AAPL_US_EQ', 'STOP:AAPL_US_EQ', 'LIMIT:MSFT_US_EQ', 'STOP:MSFT_US_EQ']), now: () => t, sleep: async ms => { t += ms; } });
  const auto = new AutoTrader({ db, lc: new Lifecycle(ex), now: () => t }); auto.setEnabled(true);
  const order = (symbol) => ({ state: 'PENDING', side: 'BUY', date: '2026-10-30', symbol, qty: 1, limit: 202, stop: 190, notional: 15958 });
  db.prepare('insert into shadow_state values(1,?)').run(JSON.stringify({ nav: [{ date: '2026-10-30' }], orders: [order('AAPL'), order('MSFT')], positions: {}, latest: { rows: [] } }));
  load(db); db.prepare("insert into instrument_check values('AAPL','AAPL_US_EQ',0,'NOT_QUOTED_IN_DOLLARS','Apple',1)").run(); // the check found a problem with Apple only
  await auto.placeNew();
  assert.equal(fx.st.orders.length, 1); assert.equal(fx.st.orders[0].ticker, 'MSFT_US_EQ'); // MSFT was never checked, so the certified list decided
  assert.equal(db.prepare("select outcome from auto_done where key like '%AAPL'").get().outcome, 'BLOCKED_NOT_VERIFIED');
  assert.match(db.prepare("select detail from auto_log where kind='BLOCKED'").get().detail, /NOT_QUOTED_IN_DOLLARS/);
});

// Cases taken from the first real run against the practice account's instrument list.
const real = { T: 'AT&T', MCD: "McDonald's", LOW: "Lowe's", XOM: 'ExxonMobil', SLB: 'SLB', UPS: 'United Parcel Service', GE: 'General Electric' };

test('real broker spellings are recognised as the same company, wrong companies are not', () => {
  const name = s => REAL.find(u => u[0] === s)[1];
  for (const [sym, theirs] of Object.entries(real)) assert.equal(sameCompany(name(sym), theirs, sym), true, `${sym}: ${name(sym)} / ${theirs}`);
  assert.equal(sameCompany('Philip Morris', 'Totally Different Holdings', 'PM'), false);
  assert.equal(sameCompany('Meta Platforms', 'Metabolic Research Corp', 'META'), false); // a shared beginning is not a shared word
  assert.equal(sameCompany('Visa', 'Visa Inc', 'V'), true); assert.equal(sameCompany('Coca Cola', 'Coca-Cola Co', 'KO'), true);
  assert.equal(sameCompany('UPS', 'UPSIDE Foods', 'UPS'), false); // an alias must be the start of a whole name, not any text
});

test('Meta is found under its old Facebook ticker, but only if that ticker really is Meta', () => {
  assert.equal(tickerFor('META'), 'FB_US_EQ'); assert.equal(tickerFor('AAPL'), 'AAPL_US_EQ'); assert.equal(symbolFor('FB_US_EQ'), 'META'); assert.equal(symbolFor('AAPL_US_EQ'), 'AAPL');
  const meta = REAL.filter(u => u[0] === 'META');
  const good = check([{ ...inst('META', { name: 'Meta Platforms' }), ticker: 'FB_US_EQ' }], meta)[0];
  assert.deepEqual([good.ok, good.ticker, good.issues], [true, 'FB_US_EQ', []]);
  const wrong = check([{ ...inst('META', { name: 'Some Unrelated Mining Company' }), ticker: 'FB_US_EQ' }], meta)[0];
  assert.deepEqual([wrong.ok, wrong.issues], [false, ['COMPANY_NAME_DIFFERS']]); // an override never hides a mistake
  assert.deepEqual(check([inst('META', { name: 'Meta Platforms' })], meta)[0].issues, ['NOT_FOUND']); // the old guess META_US_EQ would not have worked
});

test('the whole real share list passes against a broker list that spells things the way the real one does', () => {
  const list = REAL.map(([sym, name]) => ({ ...inst(sym, { name: real[sym] ?? name }), ticker: tickerFor(sym) }));
  const rows = check(list, REAL); assert.deepEqual(rows.filter(r => !r.ok).map(r => r.symbol), []);
});

test('the auto trader buys Meta at its real broker ticker, and only if that ticker is certified', async () => {
  const fx = createFixture(), db = new DatabaseSync(':memory:'); let t = Date.parse('2026-11-02T13:30:00Z'); Shadow.init(db);
  const mk = caps => new Executor({ db, adapter: new T212Demo({ key: 'K', secret: 'S', fetchImpl: fx.fetchImpl }), capabilities: new Set(caps), now: () => t, sleep: async ms => { t += ms; } });
  const order = { state: 'PENDING', side: 'BUY', date: '2026-10-30', symbol: 'META', qty: 1, limit: 600, stop: 560, notional: 47400 };
  db.prepare('insert into shadow_state values(1,?)').run(JSON.stringify({ nav: [{ date: '2026-10-30' }], orders: [order], positions: {}, latest: { rows: [] } }));
  fx.st.cash = 5000;
  const wrong = new AutoTrader({ db, lc: new Lifecycle(mk(['LIMIT:META_US_EQ', 'STOP:META_US_EQ'])), now: () => t, maxOrderGbp: 1000 }); wrong.setEnabled(true); await wrong.placeNew();
  assert.equal(fx.st.posts, 0); assert.equal(db.prepare("select outcome from auto_done where key like '%META'").get().outcome, 'BLOCKED_NOT_CERTIFIED'); // certifying the wrong ticker does nothing
  db.prepare('delete from auto_done').run();
  const right = new AutoTrader({ db, lc: new Lifecycle(mk(['LIMIT:FB_US_EQ', 'STOP:FB_US_EQ'])), now: () => t, maxOrderGbp: 1000 }); right.setEnabled(true); await right.placeNew();
  assert.equal(fx.st.orders[0].ticker, 'FB_US_EQ');
});
