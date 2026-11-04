// The numbers for a practice fill test from one current price: a buy limit 2 percent above so it fills, a protective stop well below,
// and a sell limit below the market so the exit fills at the market price. Practice account only; used by scripts/demo-fill.js.
export const MAX_QUOTE_AGE_S = 2400; // a price older than this means the market is probably closed, so the test would not fill
const r2 = x => Math.round(x * 100) / 100;
export const plan = price => ({ limit: r2(price * 1.02), stop: r2(price * 0.95), exit: r2(price * 0.98) }); // a ceiling, not a target: the price paid is the market's, and 2 percent covers a quote that is 15 to 20 minutes old
