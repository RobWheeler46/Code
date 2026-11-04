// One practice order, end to end, against the real Trading 212 DEMO account. Usage:
//   T212_DEMO_KEY=... T212_DEMO_SECRET=... node scripts/demo-cycle.js TICKER QTY LIMIT STOP
// Pick a limit well BELOW the market so the buy rests and does not fill. The script places it, checks the system sees it
// as its own, cancels it, and checks it is recorded as closed. Prints states only, never keys. Uses data/demo-cycle.db.
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { T212Demo, Executor } from '../src/broker.js';
import { Lifecycle } from '../src/lifecycle.js';

const [ticker, qty, limit, stop] = process.argv.slice(2);
if (!ticker || !(+qty > 0) || !(+limit > 0) || !(+stop > 0)) { console.error('Usage: node scripts/demo-cycle.js TICKER QTY LIMIT STOP'); process.exit(1); }
fs.mkdirSync('data', { recursive: true });
const ex = new Executor({ db: new DatabaseSync('data/demo-cycle.db'), adapter: new T212Demo({ key: process.env.T212_DEMO_KEY, secret: process.env.T212_DEMO_SECRET }), capabilities: new Set([`LIMIT:${ticker}`, `STOP:${ticker}`]) });
const lc = new Lifecycle(ex), wait = s => new Promise(r => setTimeout(r, s * 1000)), say = (step, x) => console.log(step.padEnd(26), JSON.stringify(x));
ex.recover();
if (ex.halted()) { say('earlier halt', ex.halted()); say('  tried to clear it', await lc.clearHalt()); if (ex.halted()) { say('  still halted', ex.halted()); process.exit(1); } }

say('1 baseline sync', await lc.sync());
await wait(6); // account summary allows 1 request per 5 seconds
const key = 'cycle-' + Date.now(), e = await lc.enter({ key, ticker, quantity: +qty, price: +limit, stopPrice: +stop });
say('2 entry', { state: e.state, note: e.note, reason: e.reason, broker_id: e.broker_id });
if (e.state !== 'ACCEPTED') process.exit(1);
await wait(3);
say('3 sync sees it as ours', await lc.sync()); say('  halt', ex.halted());
const c = await ex.a.cancel(e.broker_id); say('4 cancel request', { kind: c.kind, status: c.status ?? c.reason });
await wait(3);
say('5 sync after cancel', await lc.sync());
say('6 final intent', { state: ex.get(key).state, note: ex.get(key).note, halt: ex.halted() });
for (const a of ex.db.prepare("select event, detail from broker_audit where event='RECONCILE_FAILED'").all()) say('  why a read failed', a.detail);
