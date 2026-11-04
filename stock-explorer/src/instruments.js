// Do the shares we plan to trade really exist at Trading 212 under the ticker we assume (SYMBOL_US_EQ), as a US stock quoted in dollars?
// Read only: it asks the broker for its instrument list (one request, limited to 1 per 50 seconds, needs the key's metadata permission).
// This is a precondition for certifying a share, not a substitute: certification still needs a real order test on the practice account.
// Where the broker's ticker is not simply SYMBOL_US_EQ. Found by the real check: Trading 212 still lists Meta under its old Facebook ticker.
// An override is never trusted blindly: the check below still confirms the company name at that ticker.
export const TICKERS = { META: 'FB_US_EQ' };
export const tickerFor = sym => TICKERS[sym] ?? `${sym}_US_EQ`;
export const symbolFor = t => Object.entries(TICKERS).find(([, v]) => v === t)?.[0] ?? t.replace(/_US_EQ$/, '');
// Companies the broker names differently from us, compared with punctuation and spaces removed, from the start of the broker's name.
const ALIASES = { MMM: ['3m'], T: ['att'], UPS: ['unitedparcel'], GE: ['generalelectric'], SLB: ['slb', 'schlumberger'] };
const compact = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
const words = s => String(s).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 2);
// Same company? A shared whole word, or the same name ignoring punctuation (McDonalds / McDonald's, Exxon Mobil / ExxonMobil), or a known alias.
export function sameCompany(ours, theirs, symbol) {
  // The broker's name built up one whole word at a time, so a name must end where a word ends ("UPS" is not the start of "UPSIDE Foods").
  const toks = String(theirs).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean), built = new Set(toks.map((_, i) => toks.slice(0, i + 1).join('')));
  const a = compact(ours), theirWords = new Set(words(theirs));
  return words(ours).some(w => theirWords.has(w)) || (a.length >= 3 && built.has(a)) || (ALIASES[symbol] ?? []).some(x => built.has(x));
}

// Pure. `list` is the broker's instrument list, `universe` is [[symbol, name, sector], ...].
export function check(list, universe) {
  const by = new Map(list.map(i => [i.ticker, i]));
  return universe.map(([symbol, name]) => {
    const t = tickerFor(symbol), i = by.get(t), issues = [];
    const alternatives = list.filter(x => x.shortName === symbol && x.ticker !== t && x.type === 'STOCK').map(x => x.ticker);
    if (!i) issues.push('NOT_FOUND');
    else {
      if (i.type !== 'STOCK') issues.push('NOT_A_STOCK');
      if (i.currencyCode !== 'USD') issues.push('NOT_QUOTED_IN_DOLLARS');
      if (i.shortName && i.shortName !== symbol) issues.push('SHORT_NAME_DIFFERS');
      if (i.name && !sameCompany(name, i.name, symbol)) issues.push('COMPANY_NAME_DIFFERS');
    }
    const hard = issues.some(x => ['NOT_FOUND', 'NOT_A_STOCK', 'NOT_QUOTED_IN_DOLLARS'].includes(x));
    return { symbol, ticker: t, ok: !hard && !issues.includes('COMPANY_NAME_DIFFERS'), issues, name: i?.name ?? null, type: i?.type ?? null, currency: i?.currencyCode ?? null, maxOpenQuantity: i?.maxOpenQuantity ?? null, alternatives };
  });
}

export function init(db) { db.exec('create table if not exists instrument_check(symbol text primary key, ticker text, ok integer, issues text, name text, checked integer)'); }
export const load = db => { init(db); return new Map(db.prepare('select * from instrument_check').all().map(r => [r.symbol, { ...r, ok: !!r.ok, issues: r.issues ? r.issues.split(',') : [] }])); };

// Ask the broker, store the verdict for every share, and say what was found. Never places anything.
export async function verify({ db, adapter, universe, now = Date.now }) {
  init(db);
  const last = db.prepare('select max(checked) c from instrument_check').get().c;
  if (last && now() - last < 60e3) return { ok: false, reason: 'TOO_SOON', note: 'The broker allows this request once every 50 seconds.' };
  const r = await adapter.instruments();
  if (r.kind !== 'ok' || !Array.isArray(r.json)) return { ok: false, reason: r.status ? 'HTTP_' + r.status : r.reason ?? r.kind, note: r.status === 403 ? 'The API key needs the metadata permission.' : undefined };
  const rows = check(r.json, universe), put = db.prepare('insert or replace into instrument_check values(?,?,?,?,?,?)');
  db.exec('begin'); try { for (const x of rows) put.run(x.symbol, x.ticker, x.ok ? 1 : 0, x.issues.join(','), x.name, now()); db.exec('commit'); } catch (e) { db.exec('rollback'); throw e; }
  return summary(rows, now());
}
export const summary = (rows, at) => ({ ok: true, total: rows.length, good: rows.filter(x => x.ok).length, checked: new Date(at).toISOString(),
  problems: rows.filter(x => !x.ok || x.issues.length).map(x => ({ symbol: x.symbol, ticker: x.ticker, ok: x.ok, issues: x.issues, name: x.name, alternatives: x.alternatives })) });
export const stored = db => { const m = load(db); if (!m.size) return null; const rows = [...m.values()]; return summary(rows.map(r => ({ ...r, alternatives: [] })), Math.max(...rows.map(r => r.checked))); };
