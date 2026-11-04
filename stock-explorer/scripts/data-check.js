// Live check of the Yahoo daily-bar feed. Usage: node scripts/data-check.js AAPL VOD.L MSFT
// Public data, no keys. Prints how many bars, the last finished day, the last close and any issues.
import { fetchUniverse } from '../src/marketdata.js';

const symbols = process.argv.slice(2);
if (!symbols.length) { console.error('Usage: node scripts/data-check.js SYMBOL [SYMBOL...]'); process.exit(1); }
for (const [s, r] of Object.entries(await fetchUniverse(symbols)))
  console.log(s.padEnd(8), r.ok ? 'ok     ' : 'REFUSED', String(r.bars.length).padStart(4), 'bars', 'as of', r.asOf ?? '-', 'last close', r.bars.at(-1)?.c?.toFixed(2) ?? '-', r.unit ?? '', r.issues.join(' ') || '');
