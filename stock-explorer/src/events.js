// Earnings dates from the SEC's own filings list: the dates companies filed an 8-K with item 2.02 (results announced). Free, official,
// and each date is a fact that existed on the day. The next date is an estimate: last year's dates plus 364 days, which keeps the weekday
// and the season. It is a warning window, not a promise: the gate blocks anything with results expected near the holding period.
export const WINDOW = { before: 7, ahead: 14 }; // calendar days either side of the estimate that count as "close"; 14 ahead covers a 10 session hold
const DAY = 864e5, day = s => Date.parse(s + 'T00:00:00Z'), iso = t => new Date(t).toISOString().slice(0, 10);

// Items "2.02" among a company's recent 8-K filings.
export function earningsDates(raw) {
  const r = raw?.filings?.recent; if (!r?.form) return [];
  return [...new Set(r.form.map((f, i) => f === '8-K' && String(r.items?.[i] ?? '').split(',').map(x => x.trim()).includes('2.02') ? r.filingDate[i] : null).filter(Boolean))].sort();
}

// Estimated next results date after `asOf`, or null when there is not a year of history to go on.
export function expectedNext(dates, asOf) {
  const a = day(asOf), recent = dates.filter(d => day(d) <= a), last = recent.at(-1);
  if (!last || a - day(last) > 400 * DAY) return null; // stale list: no basis
  const cands = recent.filter(d => a - day(d) <= 430 * DAY).map(d => day(d) + 364 * DAY).filter(t => t > day(last) + 20 * DAY && t - a <= 120 * DAY).sort((x, y) => x - y);
  return cands.length ? iso(cands[0]) : null;
}

// The council's gate for one share on one date. Unknown is never "fine": no dates means the gate has not checked this share.
export function eventGate(dates, asOf) {
  const base = { id: 'events', name: 'Earnings and news events' };
  if (!dates?.length) return { ...base, checked: false, vetoed: false, detail: 'No earnings dates are stored for this share.' };
  const next = expectedNext(dates, asOf);
  if (!next) return { ...base, checked: false, vetoed: false, detail: 'Not enough filing history to estimate the next results date.' };
  const gap = Math.round((day(next) - day(asOf)) / DAY), close = gap >= -WINDOW.before && gap <= WINDOW.ahead;
  return { ...base, checked: true, vetoed: close, next, detail: `Results expected about ${next} (${gap >= 0 ? 'in ' + gap + ' days' : -gap + ' days ago'}).` };
}
