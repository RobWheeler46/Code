// Daily bars from Yahoo Finance's unofficial chart endpoint. PERSONAL PRACTICE USE ONLY: no licence for live trading, and the
// endpoint can change or block without notice. Everything fails closed: a symbol with any issue is not usable and says why.
// Response shape checked against live AAPL and VOD.L replies on 2026-10-31 (test/fixtures). Close is split adjusted, not dividend adjusted.
import { createHash } from 'node:crypto';

export const SOURCE = 'Yahoo Finance (unofficial, personal use only)';
// Trading 212 ticker -> Yahoo symbol. UK pairs are added only after the Trading 212 ticker is certified in the practice account.
export const MAP = { AAPL_US_EQ: 'AAPL', MSFT_US_EQ: 'MSFT' };
const UNIT = { USD: 'USD', GBp: 'GBX', GBX: 'GBX' }; // anything else (including plain GBP) is refused: pence versus pounds is too easy to get wrong
const DAY = 86400000;

// Pure: raw response text -> { ok, issues[], symbol, unit, bars[], asOf, source, sha }. `now` is epoch ms.
// kind 'fx' is for the pound-dollar rate: instrument type CURRENCY, quoted in USD per GBP, no volume.
export function parse(text, { kind = 'equity', now = Date.now(), minBars = 250, maxStaleDays = 5, maxJump = 0.5, maxGapDays = 10 } = {}) {
  const sha = createHash('sha256').update(String(text)).digest('hex').slice(0, 16), bad = (...issues) => ({ ok: false, issues, bars: [], sha, source: SOURCE });
  let j; try { j = JSON.parse(text); } catch { return bad('BAD_JSON'); }
  const r = j?.chart?.result?.[0], q = r?.indicators?.quote?.[0];
  if (!r || !q || !Array.isArray(r.timestamp)) return bad('NO_DATA');
  const m = r.meta || {}, unit = UNIT[m.currency], off = Number(m.gmtoffset);
  const fx = kind === 'fx';
  if (m.instrumentType !== (fx ? 'CURRENCY' : 'EQUITY')) return bad(fx ? 'NOT_CURRENCY' : 'NOT_EQUITY');
  if (fx ? m.currency !== 'USD' : !unit) return bad('UNSUPPORTED_CURRENCY');
  if (!Number.isFinite(off)) return bad('NO_TIMEZONE');
  const local = ms => new Date(ms + off * 1000).toISOString().slice(0, 10), today = local(now), bars = [];
  r.timestamp.forEach((t, i) => {
    const b = { date: local(t * 1000), o: q.open?.[i], h: q.high?.[i], l: q.low?.[i], c: q.close?.[i], v: q.volume?.[i] ?? 0 };
    if ([b.o, b.h, b.l, b.c].every(x => x != null)) bars.push(b); // Yahoo pads holidays and halts with null rows
  });
  if (bars.at(-1)?.date === today) bars.pop(); // the day in progress is not a finished bar
  const issues = validate(bars, { fx, today, minBars, maxStaleDays, maxJump, maxGapDays });
  return { ok: !issues.length, issues, symbol: m.symbol, unit: fx ? 'USD_PER_GBP' : unit, bars, asOf: bars.at(-1)?.date ?? null, source: SOURCE, sha };
}

// The same price checks for any source: finished bars in date order -> issue codes. `today` is the local date, so staleness is measured against it.
export function validate(bars, { fx = false, today, minBars = 250, maxStaleDays = 5, maxJump = 0.5, maxGapDays = 10 } = {}) {
  const issues = [];
  if (bars.length < minBars) issues.push('TOO_SHORT');
  if (bars.length && (Date.parse(today) - Date.parse(bars.at(-1).date)) / DAY > maxStaleDays) issues.push('STALE');
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i], p = bars[i - 1];
    if (![b.o, b.h, b.l, b.c].every(x => Number.isFinite(x) && x > 0)) { issues.push('BAD_PRICE@' + b.date); continue; }
    if (!fx && (b.h < b.l || b.c > b.h * 1.0001 || b.c < b.l * 0.9999 || b.o > b.h * 1.0001 || b.o < b.l * 0.9999)) issues.push('OHLC@' + b.date); // the rate series has odd weekend bars; only its close is used
    if (p) {
      if (b.date <= p.date) issues.push('ORDER@' + b.date);
      else if ((Date.parse(b.date) - Date.parse(p.date)) / DAY > maxGapDays) issues.push('GAP@' + b.date);
      if (Math.abs(b.c / p.c - 1) > maxJump) issues.push('JUMP@' + b.date);
    }
  }
  if (!fx && bars.length >= 5 && bars.slice(-5).every(b => !b.v)) issues.push('NO_VOLUME');
  return [...new Set(issues)].slice(0, 12);
}

export async function fetchBars(symbol, { range = '2y', fetchImpl = globalThis.fetch, now = Date.now(), timeoutMs = 10000, ...rules } = {}) {
  if (!/^[A-Z0-9.=\-]{1,12}$/.test(symbol)) return { ok: false, issues: ['BAD_SYMBOL'], bars: [], source: SOURCE };
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=1d`, { signal: ac.signal, headers: { 'user-agent': 'Mozilla/5.0' } });
    if (!res.ok) return { ok: false, issues: ['HTTP_' + res.status], bars: [], source: SOURCE };
    return { ...parse(await res.text(), { now, ...rules }), fetchedAt: new Date(now).toISOString() };
  } catch (e) { return { ok: false, issues: [e.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK'], bars: [], source: SOURCE }; } finally { clearTimeout(t); }
}

// One request at a time with a short pause: this is an unofficial endpoint, be gentle.
export async function fetchUniverse(symbols, opts = {}) {
  const out = {};
  for (const s of symbols) { out[s] = await fetchBars(s, opts); await new Promise(r => setTimeout(r, opts.pauseMs ?? 400)); }
  return out;
}

// Does our last close agree with a price the broker reports? Same unit only; the caller must pass the broker price in the bars' unit.
export const crossCheck = (res, brokerPrice, tolPct = 5) => {
  const last = res.bars?.at(-1)?.c, diffPct = last && brokerPrice > 0 ? (brokerPrice / last - 1) * 100 : null;
  return { ok: diffPct != null && Math.abs(diffPct) <= tolPct, diffPct };
};
