// Fill test on the real Trading 212 DEMO account: buys a small number of practice shares, then checks the system places
// and sees a protective stop for exactly the shares filled. Usage:
//   T212_DEMO_KEY=... T212_DEMO_SECRET=... node scripts/demo-fill.js TICKER QTY LIMIT STOP [EXIT]
// LIMIT should be just ABOVE the current price (market open) so it fills. QTY is capped at 2. Without EXIT the position and
// stop are LEFT IN PLACE (clean up by hand: cancel the stop first, then sell). With EXIT (just BELOW the price) the system
// then cancels the stop, sells and checks the account is flat. Prints states only, never keys.
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { T212Demo, Executor } from '../src/broker.js';
import { Lifecycle } from '../src/lifecycle.js';
import { fetchQuote } from '../src/eodhd.js';
import { plan, MAX_QUOTE_AGE_S } from '../src/fillplan.js';

let [ticker, qty, limit, stop, exitPrice] = process.argv.slice(2);
if (limit === 'auto') { // work the numbers out from the current price: node scripts/demo-fill.js AAPL_US_EQ 1 auto   (needs EODHD_API_KEY)
  const q = await fetchQuote(String(ticker).replace('_US_EQ', ''));
  if (!q.ok) { console.error('Could not get a price: ' + q.issue + (q.issue === 'NO_EODHD_KEY' ? '. Set EODHD_API_KEY in this window first.' : '')); process.exit(1); }
  if (q.ageSec > MAX_QUOTE_AGE_S) { console.error(`The price is ${Math.round(q.ageSec / 60)} minutes old, so the US market is probably closed. Nothing was ordered.`); process.exit(1); }
  const p = plan(q.price); [limit, stop, exitPrice] = [p.limit, p.stop, p.exit];
  console.log(`price ${q.price} (${Math.round(q.ageSec / 60)} min old): limit ${limit}, stop ${stop}, exit ${exitPrice}`);
} // optional EXIT: a sell limit just BELOW the market, to close the position afterwards
if (!ticker || !(+qty > 0 && +qty <= 2) || !(+limit > +stop && +stop > 0)) { console.error('Usage: node scripts/demo-fill.js TICKER QTY(max 2) LIMIT STOP [EXIT]   (stop below limit), or TICKER QTY auto (numbers from the current price)'); process.exit(1); }
fs.mkdirSync('data', { recursive: true });
const ex = new Executor({ db: new DatabaseSync('data/demo-fill.db'), adapter: new T212Demo({ key: process.env.T212_DEMO_KEY, secret: process.env.T212_DEMO_SECRET }), capabilities: new Set([`LIMIT:${ticker}`, `STOP:${ticker}`]) });
const lc = new Lifecycle(ex), wait = s => new Promise(r => setTimeout(r, s * 1000)), say = (step, x) => console.log(step.padEnd(28), JSON.stringify(x));
ex.recover();
if (ex.halted()) { say('earlier halt', ex.halted()); say('  tried to clear it', await lc.clearHalt()); if (ex.halted()) { say('  still halted', ex.halted()); process.exit(1); } }

say('1 baseline sync', await lc.sync());
await wait(6); // account summary allows 1 request per 5 seconds
const key = 'fill-' + Date.now(), e = await lc.enter({ key, ticker, quantity: +qty, price: +limit, stopPrice: +stop });
say('2 entry', { state: e.state, note: e.note, reason: e.reason, broker_id: e.broker_id });
if (e.state !== 'ACCEPTED') process.exit(1);

let s; // each sync waits out the 5 second read limit, so 12 passes is about 70 seconds
for (let i = 1; i <= 12; i++) {
  s = await lc.sync(); const n = ex.get(key);
  say(`3.${i} sync`, { entry: n.state, filled: ex.db.prepare('select filled from lc_fill where key=?').get(key)?.filled ?? '0', ...s, halt: ex.halted() });
  if (n.state === 'FILLED' || ex.halted() || !s.ok) break;
}
if (ex.get(key).state !== 'FILLED' && !(+ex.db.prepare('select filled from lc_fill where key=?').get(key)?.filled > 0)) {
  const c = await ex.a.cancel(e.broker_id); say('no fill: cancel request', { kind: c.kind, status: c.status ?? c.reason });
  await wait(3); say('  sync after cancel', await lc.sync()); process.exit(1);
}
say('4 sync (stop check)', await lc.sync());
const stops = ex.db.prepare("select key, state, note, qty, price, broker_id from intents where decision=? and type='STOP'").all(key);
say('5 stop intents', stops);
const live = ex.view.filter(o => o.type === 'STOP' && (o.ticker || o.instrument?.ticker) === ticker);
say('6 stop at the broker', live.map(o => ({ id: o.id, status: o.status, qty: o.quantity, stopPrice: o.stopPrice })));
const p = await ex.a.positions(); say('7 positions', Array.isArray(p.json) ? p.json.map(x => ({ t: x.instrument?.ticker, q: x.quantity })) : p.kind);
say('8 uncovered / halt', { unprotected: lc.unprotected().length, halt: ex.halted() });
if (!exitPrice) { console.log('\nLeft in place: the position and its stop. Clean up in the practice app: cancel the stop, then sell. (Or rerun with an EXIT price.)'); process.exit(0); }

say('9 exit requested', lc.exit({ entry: key, price: +exitPrice }));
for (let i = 1; i <= 14; i++) { // cancel stop, wait for the read, sell, fill: each pass waits out the 5 second read limit
  s = await lc.sync();
  say(`10.${i} sync`, { exit: lc.exitState(key), ...s, halt: ex.halted() });
  if (['DONE', 'FAILED'].includes(lc.exitState(key)) || ex.halted() || !s.ok) break;
}
const q = await ex.a.positions(); say('11 positions after', Array.isArray(q.json) ? q.json.map(x => ({ t: x.instrument?.ticker, q: x.quantity })) : q.kind);
say('12 sells', lc.sells(key).map(x => ({ type: x.type, state: x.state, note: x.note, filled: x.filled })));
say('13 result', { exit: lc.exitState(key), unprotected: lc.unprotected().length, halt: ex.halted() });
