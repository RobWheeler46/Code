// Read-only check of Trading 212 DEMO credentials. Places no orders. Usage:
//   T212_DEMO_KEY=... T212_DEMO_SECRET=... node scripts/demo-check.js
import { T212Demo } from '../src/broker.js';

const a = new T212Demo({ key: process.env.T212_DEMO_KEY, secret: process.env.T212_DEMO_SECRET });
for (const [name, call] of [['account summary', () => a.summary()], ['open positions', () => a.positions()], ['active orders', () => a.activeOrders()]]) {
  const r = await call(); // account summary allows 1 request per 5 seconds; each call here is a different endpoint
  console.log(name.padEnd(16), r.kind, r.status ?? r.reason ?? '', Array.isArray(r.json) ? `${r.json.length} items` : r.json?.currency ? `currency ${r.json.currency}` : '');
}
