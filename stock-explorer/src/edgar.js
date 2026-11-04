// Company accounts data from the US Securities and Exchange Commission's free filings database (EDGAR "company facts").
// Every figure carries the date it was filed, so nothing is used before the world could have seen it. Read only, no key.
// The SEC asks every client to identify itself with a contact: set SEC_CONTACT (an email or website). Without it nothing is fetched.
import { createHash } from 'node:crypto';
import { earningsDates } from './events.js';

export const SOURCE = 'US Securities and Exchange Commission, EDGAR company facts (free, official)';
// Company number and a pattern the returned company name must match. A wrong number is therefore refused, never trusted.
export const COMPANIES = {
  AAPL: [320193, /apple/], MSFT: [789019, /microsoft/], NVDA: [1045810, /nvidia/], AVGO: [1730168, /broadcom/], ORCL: [1341439, /oracle/], CRM: [1108524, /salesforce/],
  ADBE: [796343, /adobe/], CSCO: [858877, /cisco/], INTC: [50863, /intel/], AMD: [2488, /advanced micro/], QCOM: [804328, /qualcomm/], TXN: [97476, /texas instruments/],
  IBM: [51143, /international business|ibm/], GOOGL: [1652044, /alphabet/], META: [1326801, /meta platforms/], NFLX: [1065280, /netflix/], DIS: [1744489, /disney/],
  T: [732717, /at&t|at and t/], VZ: [732712, /verizon/], CMCSA: [1166691, /comcast/], AMZN: [1018724, /amazon/], TSLA: [1318605, /tesla/], HD: [354950, /home depot/],
  MCD: [63908, /mcdonald/], NKE: [320187, /nike/], SBUX: [829224, /starbucks/], LOW: [60667, /lowe/], PG: [80424, /procter/], KO: [21344, /coca/], PEP: [77476, /pepsi/],
  WMT: [104169, /walmart/], COST: [909832, /costco/], MDLZ: [1103982, /mondelez/], PM: [1413329, /philip morris/], CL: [21665, /colgate/], JPM: [19617, /jpmorgan/],
  V: [1403161, /visa/], MA: [1141391, /mastercard/], BAC: [70858, /bank of america|bofa/], WFC: [72971, /wells fargo/], GS: [886982, /goldman/], MS: [895421, /morgan stanley/],
  AXP: [4962, /american express/], JNJ: [200406, /johnson/], UNH: [731766, /unitedhealth/], LLY: [59478, /lilly/], MRK: [310158, /merck/], ABBV: [1551152, /abbvie/],
  PFE: [78003, /pfizer/], TMO: [97745, /thermo/], ABT: [1800, /abbott/], AMGN: [318154, /amgen/], XOM: [34088, /exxon/], CVX: [93410, /chevron/], COP: [1163165, /conoco/],
  SLB: [87347, /schlumberger|slb/], CAT: [18230, /caterpillar/], HON: [773840, /honeywell/], UPS: [1090727, /united parcel|ups/], BA: [12927, /boeing/],
  GE: [40545, /general electric|ge aerospace/], LMT: [936468, /lockheed/], DE: [315189, /deere/], NEE: [753308, /nextera/], DUK: [1326160, /duke/], LIN: [1707925, /linde/],
  SHW: [89800, /sherwin/],
};

// The first distinctive word of our name for a share must appear in the name the SEC returns, so a wrong or reassigned company number is refused.
const GENERIC = new Set(['and', 'the', 'inc', 'corp', 'group', 'company', 'companies', 'holdings', 'plc']), NAME_OVERRIDE = { ORLY: 'reilly', MCO: 'moody' };
export function namePattern(symbol, name) {
  const words = String(name).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(' ').filter(x => x.length >= 3 && !GENERIC.has(x));
  const w = NAME_OVERRIDE[symbol] ?? words[0] ?? String(name).toLowerCase().replace(/[^a-z0-9]/g, '');
  return new RegExp(w.replace(/[^a-z0-9]/g, ''));
}
// The SEC's own list of tickers and company numbers: how shares outside the hand checked table above get their number.
export async function fetchTickerList({ fetchImpl = globalThis.fetch, contact, timeoutMs = 30000 } = {}) {
  if (!contact) return { ok: false, issue: 'NO_SEC_CONTACT' };
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl('https://www.sec.gov/files/company_tickers.json', { signal: ac.signal, headers: { 'user-agent': `StockExplorerAI personal research ${contact}`, accept: 'application/json' } });
    if (!res.ok) return { ok: false, issue: 'HTTP_' + res.status };
    const j = JSON.parse(await res.text()), map = new Map();
    for (const x of Object.values(j)) if (x && typeof x.ticker === 'string' && Number.isFinite(+x.cik_str)) map.set(x.ticker.toUpperCase(), { cik: +x.cik_str, title: String(x.title ?? '') });
    return map.size ? { ok: true, map } : { ok: false, issue: 'BAD_LIST' };
  } catch (e) { return { ok: false, issue: e.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_OR_BAD_REPLY' }; } finally { clearTimeout(t); }
}

// Each figure may sit under different labels over the years; a period takes the first label (in this order) that reports it.
const FLOW = { rev: ['RevenueFromContractWithCustomerExcludingAssessedTax', 'Revenues', 'RevenueFromContractWithCustomerIncludingAssessedTax', 'SalesRevenueNet'],
  ni: ['NetIncomeLoss'], eps: ['EarningsPerShareDiluted'], opinc: ['OperatingIncomeLoss'], ocf: ['NetCashProvidedByUsedInOperatingActivities'],
  capex: ['PaymentsToAcquirePropertyPlantAndEquipment', 'PaymentsToAcquireProductiveAssets'], shares: ['WeightedAverageNumberOfDilutedSharesOutstanding'] };
const UNIT = { eps: 'USD/shares', shares: 'shares' }, INSTANT = { equity: ['StockholdersEquity', 'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest'] };
const annual = f => /^10-K/.test(f.form) || /^10-Q/.test(f.form), ok = f => annual(f) && Number.isFinite(f.val) && f.filed && f.end;

// Raw company facts -> the compact shape the rest of the system stores: flows {s,e,v,f} and instants {e,v,f}, earliest filing per period.
export function extract(raw) {
  const g = raw?.facts?.['us-gaap'] ?? {}, rows = (tag, unit) => (g[tag]?.units?.[unit] ?? []).filter(ok);
  const merge = (tags, unit, key) => { // first label wins per period; the earliest filing of that period wins within a label
    const out = new Map();
    for (const t of tags) {
      const mine = new Map();
      for (const f of rows(t, unit)) { const k = key(f), p = mine.get(k); if (!p || f.filed < p.f) mine.set(k, { s: f.start, e: f.end, v: f.val, f: f.filed }); }
      for (const [k, v] of mine) if (!out.has(k)) out.set(k, v);
    }
    return [...out.values()].sort((a, b) => a.e.localeCompare(b.e));
  };
  const flows = Object.fromEntries(Object.entries(FLOW).map(([k, tags]) => [k, merge(tags, UNIT[k] ?? 'USD', f => `${f.start}|${f.end}`).filter(p => p.s)]));
  const inst = { equity: merge(INSTANT.equity, 'USD', f => f.end) };
  const lt = merge(['LongTermDebt'], 'USD', f => f.end), nc = merge(['LongTermDebtNoncurrent'], 'USD', f => f.end), cu = merge(['LongTermDebtCurrent'], 'USD', f => f.end);
  const have = new Map(lt.map(p => [p.e, p])), cur = new Map(cu.map(p => [p.e, p]));
  for (const p of nc) if (!have.has(p.e)) { const c = cur.get(p.e); have.set(p.e, { e: p.e, v: p.v + (c?.v ?? 0), f: c && c.f > p.f ? c.f : p.f }); } // total debt when only the parts are reported
  inst.debt = [...have.values()].sort((a, b) => a.e.localeCompare(b.e));
  return { name: raw?.entityName ?? '', flows, inst };
}

// The company's filings list, reduced to the dates it announced results (8-K item 2.02). Same identity check as the accounts data.
export async function fetchEarnings(symbol, { fetchImpl = globalThis.fetch, contact, timeoutMs = 20000, company } = {}) {
  const co = company ?? COMPANIES[symbol];
  if (!co) return { ok: false, issue: 'UNKNOWN_SYMBOL' };
  if (!contact) return { ok: false, issue: 'NO_SEC_CONTACT' };
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`https://data.sec.gov/submissions/CIK${String(co[0]).padStart(10, '0')}.json`, { signal: ac.signal, headers: { 'user-agent': `StockExplorerAI personal research ${contact}`, accept: 'application/json' } });
    if (!res.ok) return { ok: false, issue: 'HTTP_' + res.status };
    const raw = JSON.parse(await res.text());
    if (!co[1].test(String(raw.name ?? '').toLowerCase().replace(/\s+/g, ' '))) return { ok: false, issue: `NAME_MISMATCH(${raw.name})` };
    const dates = earningsDates(raw); if (!dates.length) return { ok: false, issue: 'NO_EARNINGS_FILINGS' };
    return { ok: true, dates };
  } catch (e) { return { ok: false, issue: e.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_OR_BAD_REPLY' }; } finally { clearTimeout(t); }
}
export async function fetchFacts(symbol, { fetchImpl = globalThis.fetch, contact, timeoutMs = 20000, company } = {}) {
  const co = company ?? COMPANIES[symbol];
  if (!co) return { ok: false, issue: 'UNKNOWN_SYMBOL' };
  if (!contact) return { ok: false, issue: 'NO_SEC_CONTACT' };
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`https://data.sec.gov/api/xbrl/companyfacts/CIK${String(co[0]).padStart(10, '0')}.json`, { signal: ac.signal, headers: { 'user-agent': `StockExplorerAI personal research ${contact}`, 'accept-encoding': 'gzip' } });
    if (!res.ok) return { ok: false, issue: 'HTTP_' + res.status };
    const text = await res.text(), raw = JSON.parse(text);
    if (!co[1].test(String(raw.entityName ?? '').toLowerCase().replace(/\s+/g, ' '))) return { ok: false, issue: `NAME_MISMATCH(${raw.entityName})` };
    const facts = extract(raw), latest = Object.values(facts.flows).flat().concat(facts.inst.equity, facts.inst.debt).reduce((m, p) => (p.f > m ? p.f : m), '');
    if (!facts.flows.rev.length && !facts.flows.ni.length) return { ok: false, issue: 'NO_USABLE_FACTS' };
    return { ok: true, facts, latestFiled: latest, sha: createHash('sha256').update(text).digest('hex').slice(0, 16) };
  } catch (e) { return { ok: false, issue: e.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_OR_BAD_REPLY' }; } finally { clearTimeout(t); }
}
