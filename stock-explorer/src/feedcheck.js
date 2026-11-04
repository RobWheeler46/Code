// Does the price feed agree with what the practice account really did? For every practice fill: was its price inside that day's high and low
// in the feed, and, if it filled in the first ten minutes after the US open, how far was it from the feed's opening price? Read only.
// It is evidence about the feed (and about execution) from real fills, for free, and it feeds one item on the go-live checklist.
import { symbolFor } from './instruments.js';

const NY = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
export function nyParts(iso) { // the fill's New York date (the feed's bar date) and minutes after midnight there
  const p = Object.fromEntries(NY.formatToParts(new Date(iso)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: (+p.hour % 24) * 60 + +p.minute };
}
export const atOpen = iso => { const m = nyParts(iso).minutes; return m >= 570 && m <= 580; }; // 09:30 to 09:40 New York, both seasons
export const TOLERANCE = .002; // a fill may sit this far outside the feed's range (rounding, the feed's regular hours only)

// One fill against one bar. A missing bar is "pending": the feed's bar for a day appears the next morning.
export function compareFill(f, bar) {
  const base = { ...f, date: nyParts(f.at).date, atOpen: atOpen(f.at) };
  if (!bar) return { ...base, status: 'pending', inRange: null, openDiffPct: null };
  const inRange = f.price >= bar.l * (1 - TOLERANCE) && f.price <= bar.h * (1 + TOLERANCE);
  return { ...base, status: 'compared', bar, inRange, openDiffPct: base.atOpen ? (f.price / bar.o - 1) * 100 : null };
}

export function summarise(rows) {
  const done = rows.filter(r => r.status === 'compared'), open = done.filter(r => r.openDiffPct != null), mean = a => a.reduce((s, v) => s + v, 0) / a.length;
  return { fills: rows.length, compared: done.length, pending: rows.length - done.length, outOfRange: done.filter(r => !r.inRange).length, atOpenCount: open.length,
    meanAbsOpenDiffPct: open.length ? mean(open.map(r => Math.abs(r.openDiffPct))) : null, meanOpenDiffPct: open.length ? mean(open.map(r => r.openDiffPct)) : null,
    worstOpenDiffPct: open.length ? open.reduce((w, r) => Math.abs(r.openDiffPct) > Math.abs(w) ? r.openDiffPct : w, 0) : null };
}

// Everything the screen and the checklist need, from the stored fills and the stored bars.
export function report(db, limit = 30) {
  let fills = [];
  try { fills = db.prepare('select p.key, p.price, p.at, p.qty, i.ticker, i.side, i.type from lc_fillpx p join intents i on i.key = p.key where p.at is not null order by p.at').all(); } catch { /* nothing recorded yet */ }
  const bar = (symbol, date) => { try { return db.prepare('select o, h, l, c from shadow_bars where symbol=? and date=?').get(symbol, date) ?? null; } catch { return null; } }; // no stored bars yet means pending
  const rows = fills.map(f => { const symbol = symbolFor(f.ticker); return { ...compareFill(f, bar(symbol, nyParts(f.at).date)), symbol }; });
  return { summary: summarise(rows), rows: rows.slice(-limit).reverse() };
}
