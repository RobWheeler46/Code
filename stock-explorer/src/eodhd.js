// EODHD daily bars (a licensed feed) kept beside Yahoo's, for comparison only. Nothing here feeds the engine, the paper run or any order.
// Set EODHD_API_KEY on the server. The key travels in the request address as the provider requires, so replies and errors are reduced to short codes and the address is never stored.
import { createHash } from 'node:crypto';
import { validate } from './marketdata.js';

export const SOURCE = 'EODHD end of day prices';
export const DISAGREE_PCT = 1; // a close this far from the other feed counts as a disagreement
const DAY = 864e5;

export function init(db) {
  db.exec(`create table if not exists shadow_bars_eodhd(symbol text not null, date text not null, o real, h real, l real, c real, ac real, v real, primary key(symbol, date));
    create table if not exists shadow_eodhd_issue(symbol text primary key, at text not null, issue text not null);`);
}

// Pure: raw reply text -> { ok, issues[], bars[], sha }. Bars carry the plain close and the dividend adjusted close; the comparison shows which one matches Yahoo.
export function parse(text, { now = Date.now() } = {}) {
  const sha = createHash('sha256').update(String(text)).digest('hex').slice(0, 16), bad = i => ({ ok: false, issues: [i], bars: [], sha });
  let j; try { j = JSON.parse(text); } catch { return bad('BAD_JSON'); }
  if (!Array.isArray(j)) return bad('NOT_A_LIST');
  const today = new Date(now).toISOString().slice(0, 10), bars = [];
  for (const x of j) {
    const b = { date: x.date, o: +x.open, h: +x.high, l: +x.low, c: +x.close, ac: +x.adjusted_close, v: +x.volume || 0 };
    if (/^\d{4}-\d{2}-\d{2}$/.test(b.date) && b.date < today && [b.o, b.h, b.l, b.c].every(n => Number.isFinite(n) && n > 0)) bars.push({ ...b, ac: b.ac > 0 ? b.ac : b.c });
  }
  return bars.length ? { ok: true, issues: [], bars, sha } : bad('NO_DATA');
}

// Our symbol -> EODHD code and exchange. London shares end in .L here (VOD.L), which also keeps them apart from US tickers (BA.L against BA).
export const parts = sym => sym.endsWith('.L') ? [sym.slice(0, -2), 'LSE'] : [sym, 'US'];

export async function fetchBars(symbol, { key = process.env.EODHD_API_KEY, fetchImpl = globalThis.fetch, now = Date.now(), years = 5, timeoutMs = 15000, exchange = 'US' } = {}) {
  if (!key) return { ok: false, issues: ['NO_EODHD_KEY'], bars: [] };
  if (!/^[A-Z0-9.\-]{1,12}$/.test(symbol)) return { ok: false, issues: ['BAD_SYMBOL'], bars: [] };
  const from = new Date(now - years * 365 * DAY).toISOString().slice(0, 10), ac = new AbortController(), t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`https://eodhd.com/api/eod/${symbol}.${exchange}?api_token=${encodeURIComponent(key)}&fmt=json&period=d&from=${from}`, { signal: ac.signal });
    if (!res.ok) return { ok: false, issues: ['HTTP_' + res.status], bars: [] };
    return parse(await res.text(), { now });
  } catch (e) { return { ok: false, issues: [e.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK'], bars: [] }; } finally { clearTimeout(t); }
}

// Splits: EODHD's plain prices are not split adjusted (Yahoo's are), so old prices are divided by each later split. Dividends are left alone.
export function parseSplits(text) {
  let j; try { j = JSON.parse(text); } catch { return { ok: false, issue: 'BAD_JSON' }; }
  if (!Array.isArray(j)) return { ok: false, issue: 'NOT_A_LIST' };
  const splits = [];
  for (const x of j) { const m = /^([\d.]+)\s*\/\s*([\d.]+)$/.exec(String(x.split ?? '')), f = m && m[1] / m[2]; if (/^\d{4}-\d{2}-\d{2}$/.test(x.date) && f > 0 && Number.isFinite(f)) splits.push({ date: x.date, factor: f }); else return { ok: false, issue: 'BAD_SPLIT' }; }
  return { ok: true, splits };
}
export function splitAdjust(bars, splits) {
  const last = bars.at(-1)?.date; splits = splits.filter(s => s.date <= last); // an announced split that has not taken effect yet changes nothing
  return bars.map(b => { const f = splits.reduce((p, s) => s.date > b.date ? p * s.factor : p, 1); return f === 1 ? b : { ...b, o: b.o / f, h: b.h / f, l: b.l / f, c: b.c / f, v: b.v * f }; });
}
export async function fetchSplits(symbol, { key = process.env.EODHD_API_KEY, fetchImpl = globalThis.fetch, timeoutMs = 15000, exchange = 'US' } = {}) {
  if (!key) return { ok: false, issue: 'NO_EODHD_KEY' };
  if (!/^[A-Z0-9.\-]{1,12}$/.test(symbol)) return { ok: false, issue: 'BAD_SYMBOL' };
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`https://eodhd.com/api/splits/${symbol}.${exchange}?api_token=${encodeURIComponent(key)}&fmt=json&from=1990-01-01`, { signal: ac.signal });
    return res.ok ? parseSplits(await res.text()) : { ok: false, issue: 'SPLITS_HTTP_' + res.status };
  } catch (e) { return { ok: false, issue: e.name === 'AbortError' ? 'SPLITS_TIMEOUT' : 'SPLITS_NETWORK' }; } finally { clearTimeout(t); }
}

// Dividends: the ex-dividend date and the amount per share, already adjusted for splits, which is the same basis as the stored prices. Cash goes to whoever held the share the day before the ex date.
export function parseDividends(text) {
  let j; try { j = JSON.parse(text); } catch { return { ok: false, issue: 'BAD_JSON' }; }
  if (!Array.isArray(j)) return { ok: false, issue: 'NOT_A_LIST' };
  const divs = [];
  for (const x of j) { const v = Number(x.value ?? x.unadjustedValue); if (/^\d{4}-\d{2}-\d{2}$/.test(x.date) && v > 0 && Number.isFinite(v)) divs.push({ date: x.date, amount: v }); else return { ok: false, issue: 'BAD_DIVIDEND' }; }
  return { ok: true, divs };
}
export async function fetchDividends(symbol, { key = process.env.EODHD_API_KEY, fetchImpl = globalThis.fetch, timeoutMs = 15000, exchange = 'US', from = '2000-01-01' } = {}) {
  if (!key) return { ok: false, issue: 'NO_EODHD_KEY' };
  if (!/^[A-Z0-9.-]{1,12}$/.test(symbol)) return { ok: false, issue: 'BAD_SYMBOL' };
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`https://eodhd.com/api/div/${symbol}.${exchange}?api_token=${encodeURIComponent(key)}&fmt=json&from=${from}`, { signal: ac.signal });
    return res.ok ? parseDividends(await res.text()) : { ok: false, issue: 'DIV_HTTP_' + res.status };
  } catch (e) { return { ok: false, issue: e.name === 'AbortError' ? 'DIV_TIMEOUT' : 'DIV_NETWORK' }; } finally { clearTimeout(t); }
}

// A share (or the pound-dollar rate, fx) as the main price source: bars, split adjusted, put through the same checks as every source. `rules` are marketdata.validate's.
// Any problem with the split list refuses the share: prices that might be unadjusted are never used.
export async function fetchPrimary(symbol, { fx = false, rules = {}, ...opts } = {}) {
  const [code, exchange] = fx ? [symbol, 'FOREX'] : parts(symbol), r = await fetchBars(code, { ...opts, exchange });
  if (!r.ok) return r;
  let bars = r.bars, splits = [];
  const sleep = ms => new Promise(ok => setTimeout(ok, ms));
  if (!fx) {
    let sp; // a split list refused for going too fast or a server hiccup is asked for again, a little later each time, without repeating the price download
    for (let t = 1; t <= 3; t++) { sp = await fetchSplits(code, { ...opts, exchange }); if (sp.ok || !/^SPLITS_(HTTP_(429|5[0-9][0-9])|TIMEOUT|NETWORK)$/.test(sp.issue) || t === 3) break; await sleep(opts.fetchImpl ? 0 : 4000 * t); }
    if (!sp.ok) return { ok: false, issues: [sp.issue], bars: [], sha: r.sha }; splits = sp.splits; bars = splitAdjust(bars, splits); }
  const today = new Date(opts.now ?? Date.now()).toISOString().slice(0, 10), issues = validate(bars, { fx, today, ...rules });
  return { ok: !issues.length, issues, bars, splits: fx ? [] : (bars.length ? splits : []), asOf: bars.at(-1)?.date ?? null, source: SOURCE, sha: r.sha, fetchedAt: new Date(opts.now ?? Date.now()).toISOString() };
}

// Did a split explain why history we already hold now differs? True only when every overlapping day before the split is off by exactly its ratio and every day after is unchanged.
// mine: date -> stored close; bars: the freshly adjusted bars. Returns the split, or null (then it is an unexplained revision and stays an error).
export function explainSplit(mine, bars, splits, tol = 0.005) {
  for (const sp of splits) {
    if (!(sp.factor > 0) || sp.factor === 1) continue;
    let pre = 0, ok = true;
    for (const b of bars) {
      const c = mine.get(b.date); if (c == null) continue;
      const want = b.date < sp.date ? sp.factor : 1;
      if (Math.abs(c / (Math.round(b.c * 1e4) / 1e4) / want - 1) > tol) { ok = false; break; }
      if (b.date < sp.date) pre++;
    }
    if (ok && pre > 0) return sp;
  }
  return null;
}

// Plain words for the codes a failed request leaves behind, so a bad key or a used up allowance reads as what it is.
const PLAIN = { 401: 'EODHD rejected the key. Check EODHD_API_KEY on the server.', 402: 'Your EODHD plan does not cover this request. Check it includes end of day prices, splits and currency rates.', 403: 'Your EODHD plan does not cover this request, or the key is blocked. Check the plan and the key.',
  404: 'EODHD does not have that symbol.', 429: 'EODHD refused requests for now: either they came too fast or the daily allowance is used up. Wait a few minutes and try again; Today shows how many calls were used.' };
export function plain(code) {
  const m = /^(?:SPLITS_)?HTTP_(\d{3})$/.exec(String(code));
  if (m) return PLAIN[m[1]] ?? (+m[1] >= 500 ? 'EODHD had a server problem. Try again later.' : null);
  return { NO_EODHD_KEY: 'No EODHD key is set on the server (EODHD_API_KEY).', TIMEOUT: 'EODHD took too long to answer.', NETWORK: 'EODHD could not be reached.', SPLITS_TIMEOUT: 'EODHD took too long to answer.', SPLITS_NETWORK: 'EODHD could not be reached.' }[code] ?? null;
}
// From a list like "AAPL: HTTP_401", the plain sentence for the most common code (or null when none is one we can explain), with how many requests it hit.
export function explainIssues(issues) {
  const count = new Map();
  for (const i of issues) { const c = (/: ([A-Z_0-9]+)/.exec(String(i)) ?? [])[1]; if (c && plain(c)) count.set(c, (count.get(c) ?? 0) + 1); }
  const top = [...count].sort((a, b) => b[1] - a[1])[0];
  return top ? `${plain(top[0])} (${top[1]} request${top[1] === 1 ? '' : 's'} affected)` : null;
}

// Today's call count against the plan's allowance. Only the counts and the plan name are kept; the account's name and email in the reply are dropped.
export async function fetchUsage({ key = process.env.EODHD_API_KEY, fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
  if (!key) return { ok: false };
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`https://eodhd.com/api/user?api_token=${encodeURIComponent(key)}&fmt=json`, { signal: ac.signal });
    if (!res.ok) return { ok: false };
    const j = JSON.parse(await res.text()), used = Number(j.apiRequests), limit = Number(j.dailyRateLimit);
    return Number.isFinite(used) && Number.isFinite(limit) && limit > 0 ? { ok: true, used, limit, plan: typeof j.subscriptionType === 'string' ? j.subscriptionType.slice(0, 40) : null, date: typeof j.apiRequestsDate === 'string' ? j.apiRequestsDate.slice(0, 10) : null } : { ok: false };
  } catch { return { ok: false }; } finally { clearTimeout(t); }
}

// London prices must be in pence (GBX): a pounds quote would be 100 times out and silently wreck every score. The exchange's own instrument list says which, so ask it first.
// Returns { ok, currencies: Map(code -> currency) }; any failure is not ok, so the caller refuses rather than guesses.
export async function fetchCurrencies(exchange, { key = process.env.EODHD_API_KEY, fetchImpl = globalThis.fetch, timeoutMs = 30000 } = {}) {
  if (!key) return { ok: false, issue: 'NO_EODHD_KEY' };
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`https://eodhd.com/api/exchange-symbol-list/${exchange}?api_token=${encodeURIComponent(key)}&fmt=json`, { signal: ac.signal });
    if (!res.ok) return { ok: false, issue: 'HTTP_' + res.status };
    const j = JSON.parse(await res.text()); if (!Array.isArray(j)) return { ok: false, issue: 'BAD_LIST' };
    const m = new Map(); for (const x of j) if (typeof x.Code === 'string' && typeof x.Currency === 'string') m.set(x.Code, x.Currency);
    return m.size ? { ok: true, currencies: m } : { ok: false, issue: 'BAD_LIST' };
  } catch (e) { return { ok: false, issue: e.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK' }; } finally { clearTimeout(t); }
}
export const PENCE = new Set(['GBX', 'GBp']);

// The latest price (the provider may delay it by up to about twenty minutes) and how old it is, for the practice fill test script.
export async function fetchQuote(code, { exchange = 'US', key = process.env.EODHD_API_KEY, fetchImpl = globalThis.fetch, now = Date.now(), timeoutMs = 10000 } = {}) {
  if (!key) return { ok: false, issue: 'NO_EODHD_KEY' };
  if (!/^[A-Z0-9.-]{1,12}$/.test(code)) return { ok: false, issue: 'BAD_SYMBOL' };
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`https://eodhd.com/api/real-time/${code}.${exchange}?api_token=${encodeURIComponent(key)}&fmt=json`, { signal: ac.signal });
    if (!res.ok) return { ok: false, issue: 'HTTP_' + res.status };
    const j = JSON.parse(await res.text()), price = Number(j.close), ts = Number(j.timestamp);
    return price > 0 && Number.isFinite(ts) ? { ok: true, price, ageSec: Math.max(0, Math.round(now / 1000 - ts)) } : { ok: false, issue: 'BAD_QUOTE' };
  } catch (e) { return { ok: false, issue: e.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK' }; } finally { clearTimeout(t); }
}

// One failing share never blocks the others; its reason is kept and shown. Three at a time.
export async function refresh(db, symbols, opts = {}) {
  init(db);
  const put = db.prepare('insert or replace into shadow_bars_eodhd values(?,?,?,?,?,?,?,?)'), bad = db.prepare('insert or replace into shadow_eodhd_issue values(?,?,?)'), good = db.prepare('delete from shadow_eodhd_issue where symbol=?');
  const at = new Date(opts.now ?? Date.now()).toISOString(); let next = 0, fetched = 0; const failed = [];
  await Promise.all([0, 1, 2].map(async () => {
    while (next < symbols.length) {
      const sym = symbols[next++], [code, exchange] = parts(sym), r = await fetchBars(code, { ...opts, exchange }), sp = r.ok ? await fetchSplits(code, { ...opts, exchange }) : null; // without the split list the prices cannot be trusted, so the share fails closed
      const issue = !r.ok ? r.issues[0] : !sp.ok ? sp.issue : null;
      if (issue) { failed.push(`${sym}: ${issue}`); bad.run(sym, at, issue); if (issue === 'NO_EODHD_KEY') return; continue; }
      r.bars = splitAdjust(r.bars, sp.splits);
      db.exec('begin'); try { for (const b of r.bars) put.run(sym, b.date, b.o, b.h, b.l, b.c, b.ac, b.v); good.run(sym); db.exec('commit'); } catch (e) { db.exec('rollback'); throw e; }
      fetched++;
    }
  }));
  return { fetched, failed: failed.sort() };
}

// The main feed (shadow_bars) against the other one on the days both hold. Yahoo's close is split adjusted only, so the plain close is the like for like figure.
// other: 'shadow_bars_eodhd' while Yahoo is the main feed, 'shadow_bars_yahoo' once EODHD is. Table names are fixed here, never from a request.
export function compare(db, symbols, { other = 'shadow_bars_eodhd', firstName = 'Yahoo', secondName = 'EODHD' } = {}) {
  init(db);
  const fq = db.prepare('select date, o, h, l, c from shadow_bars where symbol=?'), sq = db.prepare(`select date, o, h, l, c, ${other === 'shadow_bars_eodhd' ? 'ac' : 'null as ac'} from ${other} where symbol=?`);
  const issues = other === 'shadow_bars_eodhd' ? new Map(db.prepare('select symbol, issue from shadow_eodhd_issue').all().map(r => [r.symbol, r.issue])) : new Map();
  const rows = [], worst = [], all = []; let days = 0, sumC = 0, sumO = 0, sumAc = 0, sumH = 0, sumL = 0, bigO = 0, missS = 0, missF = 0, bigC = 0;
  for (const symbol of symbols) {
    const f = new Map(fq.all(symbol).map(r => [r.date, r])), e = new Map(sq.all(symbol).map(r => [r.date, r]));
    if (!e.size) { rows.push({ symbol, days: 0, issue: issues.get(symbol) ?? 'NOT_FETCHED_YET' }); continue; }
    const lo = [...e.keys()].sort()[0], hi = [...e.keys()].sort().at(-1);
    let n = 0, c = 0, o = 0, h = 0, l = 0, ac = 0, mf = 0, ms = 0, big = 0;
    for (const [d, a] of f) {
      if (d < lo || d > hi) continue;
      const b = e.get(d); if (!b) { ms++; continue; }
      const dc = Math.abs(b.c / a.c - 1) * 100;
      n++; all.push(dc); c += dc; const dopen = Math.abs(b.o / a.o - 1) * 100; o += dopen; h += Math.abs(b.h / a.h - 1) * 100; l += Math.abs(b.l / a.l - 1) * 100; if (dopen > DISAGREE_PCT) bigO++; ac += b.ac == null ? 0 : Math.abs(b.ac / a.c - 1) * 100;
      if (dc > DISAGREE_PCT) { big++; worst.push({ symbol, date: d, diffPct: (b.c / a.c - 1) * 100 }); }
    }
    for (const d of e.keys()) if (!f.has(d) && d >= [...f.keys()].sort()[0]) mf++;
    days += n; sumC += c; sumO += o; sumH += h; sumL += l; sumAc += ac; missS += ms; missF += mf; bigC += big;
    rows.push({ symbol, days: n, meanClosePct: n ? c / n : null, bigGaps: big, missingAtSecond: ms, missingAtFirst: mf, issue: issues.get(symbol) ?? null });
  }
  const covered = rows.filter(r => r.days > 0).length;
  return { shares: symbols.length, covered, days, meanClosePct: days ? sumC / days : null, medianClosePct: all.length ? all.sort((a, b) => a - b)[all.length >> 1] : null, meanOpenPct: days ? sumO / days : null, meanHighPct: days ? sumH / days : null, meanLowPct: days ? sumL / days : null, bigOpenGaps: bigO,
    meanAdjustedClosePct: other === 'shadow_bars_eodhd' && days ? sumAc / days : null, bigGaps: bigC, missingAtSecond: missS, missingAtFirst: missF, disagreePct: DISAGREE_PCT,
    worst: worst.sort((a, b) => Math.abs(b.diffPct) - Math.abs(a.diffPct)).slice(0, 10), rows, firstName, secondName, source: SOURCE };
}
