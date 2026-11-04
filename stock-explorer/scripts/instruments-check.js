// Read-only: do the shares exist at Trading 212 (practice) under the ticker we assume, as US stocks quoted in dollars? Usage:
//   T212_DEMO_KEY=... T212_DEMO_SECRET=... node scripts/instruments-check.js
// Places nothing. One request to the broker, which allows it once every 50 seconds; the key needs the metadata permission.
import { T212Demo } from '../src/broker.js';
import { UNIVERSE } from '../src/shadow.js';
import { check } from '../src/instruments.js';

const r = await new T212Demo({ key: process.env.T212_DEMO_KEY, secret: process.env.T212_DEMO_SECRET }).instruments();
if (r.kind !== 'ok' || !Array.isArray(r.json)) { console.log('Could not read the instrument list:', r.status ?? r.reason ?? r.kind, r.status === 403 ? '(the API key needs the metadata permission)' : ''); process.exit(1); }
const rows = check(r.json, UNIVERSE), bad = rows.filter(x => !x.ok), odd = rows.filter(x => x.ok && x.issues.length);
console.log(`${r.json.length} instruments at the broker. ${rows.length - bad.length} of ${rows.length} shares found as US stocks quoted in dollars.`);
for (const x of bad) console.log('PROBLEM ', x.symbol.padEnd(6), x.ticker.padEnd(14), x.issues.join(', '), x.name ? `(broker calls it: ${x.name})` : '', x.alternatives.length ? `other listings: ${x.alternatives.join(', ')}` : '');
for (const x of odd) console.log('NOTE    ', x.symbol.padEnd(6), x.ticker.padEnd(14), x.issues.join(', '));
console.log('\nLowest limits on position size:', rows.filter(x => x.maxOpenQuantity).sort((a, b) => a.maxOpenQuantity - b.maxOpenQuantity).slice(0, 3).map(x => `${x.symbol} ${x.maxOpenQuantity}`).join(', '));
console.log('This is only a precondition. A share is certified after a real order test on the practice account.');
