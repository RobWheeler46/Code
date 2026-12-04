// SHADOW_FORWARD: the same decision engine on real daily prices, with a paper portfolio and NO orders sent anywhere.
// This module imports no broker code. Real bars are stored append only (so a run is reproducible), each new session is
// stepped once, and any revision of stored history stops the run instead of silently changing past decisions.
import * as E from './engine.js';
import { fetchBars, SOURCE } from './marketdata.js';
import * as Eodhd from './eodhd.js';
import { fetchFacts, fetchEarnings, fetchTickerList, namePattern, COMPANIES, SOURCE as ACCOUNTS_SOURCE } from './edgar.js';
import { buildFund } from './fundamentals.js';

export const SHADOW_MODE = 'SHADOW_FORWARD';
export const REVISION_TOLERATED = 0.03, REVISION_ISOLATED = 0.05, REVISION_ISOLATED_DAYS = 5, REVISION_RECENT = 6, REVISION_RECENT_TOLERATED = 0.015, REPLACE_MAX = 3; // more shares than this rewritten in one fetch looks like a provider fault, not a correction // recent days: closing prices are often finalised a few days later (London especially), by a fraction of a percent; a split moves far more // up to 3 percent on any old days; up to 5 percent when only a handful of old days differ (a split or rights issue moves every earlier day)
//  // an old day the feed now prices up to 3 percent differently is a correction, not a split: ignored and recorded
export const MOVE_FLAG = 0.15; // a one day move bigger than this with no split to explain it is flagged for a look
export const isUK = sym => sym.endsWith('.L'); // London shares carry a .L suffix: VOD.L
export const CAPITAL = 3000, FX = 'GBPUSD=X', SPREAD_BP = 4, SPREAD_BP_UK = 8, MIN_HISTORY = 260, RANGE = '5y'; // spread is an assumption for large US shares, not a measurement
// Large, long listed US shares across every sector. Chosen for having five years of history, so today's index still shapes the list (some hindsight).
export const UNIVERSE = [
  ['AAPL', 'Apple', 'Technology'], ['MSFT', 'Microsoft', 'Technology'], ['NVDA', 'Nvidia', 'Technology'], ['AVGO', 'Broadcom', 'Technology'], ['ORCL', 'Oracle', 'Technology'], ['CRM', 'Salesforce', 'Technology'],
  ['ADBE', 'Adobe', 'Technology'], ['CSCO', 'Cisco', 'Technology'], ['INTC', 'Intel', 'Technology'], ['AMD', 'Advanced Micro Devices', 'Technology'], ['QCOM', 'Qualcomm', 'Technology'],
  ['TXN', 'Texas Instruments', 'Technology'], ['IBM', 'IBM', 'Technology'],
  ['GOOGL', 'Alphabet', 'Communication'], ['META', 'Meta Platforms', 'Communication'], ['NFLX', 'Netflix', 'Communication'], ['DIS', 'Disney', 'Communication'], ['T', 'AT and T', 'Communication'],
  ['VZ', 'Verizon', 'Communication'], ['CMCSA', 'Comcast', 'Communication'],
  ['AMZN', 'Amazon', 'Consumer discretionary'], ['TSLA', 'Tesla', 'Consumer discretionary'], ['HD', 'Home Depot', 'Consumer discretionary'], ['MCD', 'McDonalds', 'Consumer discretionary'],
  ['NKE', 'Nike', 'Consumer discretionary'], ['SBUX', 'Starbucks', 'Consumer discretionary'], ['LOW', 'Lowes', 'Consumer discretionary'],
  ['PG', 'Procter and Gamble', 'Consumer staples'], ['KO', 'Coca Cola', 'Consumer staples'], ['PEP', 'PepsiCo', 'Consumer staples'], ['WMT', 'Walmart', 'Consumer staples'], ['COST', 'Costco', 'Consumer staples'],
  ['MDLZ', 'Mondelez', 'Consumer staples'], ['PM', 'Philip Morris', 'Consumer staples'], ['CL', 'Colgate Palmolive', 'Consumer staples'],
  ['JPM', 'JPMorgan Chase', 'Financials'], ['V', 'Visa', 'Financials'], ['MA', 'Mastercard', 'Financials'], ['BAC', 'Bank of America', 'Financials'], ['WFC', 'Wells Fargo', 'Financials'],
  ['GS', 'Goldman Sachs', 'Financials'], ['MS', 'Morgan Stanley', 'Financials'], ['AXP', 'American Express', 'Financials'],
  ['JNJ', 'Johnson and Johnson', 'Healthcare'], ['UNH', 'UnitedHealth', 'Healthcare'], ['LLY', 'Eli Lilly', 'Healthcare'], ['MRK', 'Merck', 'Healthcare'], ['ABBV', 'AbbVie', 'Healthcare'],
  ['PFE', 'Pfizer', 'Healthcare'], ['TMO', 'Thermo Fisher', 'Healthcare'], ['ABT', 'Abbott', 'Healthcare'], ['AMGN', 'Amgen', 'Healthcare'],
  ['XOM', 'Exxon Mobil', 'Energy'], ['CVX', 'Chevron', 'Energy'], ['COP', 'ConocoPhillips', 'Energy'], ['SLB', 'Schlumberger', 'Energy'],
  ['CAT', 'Caterpillar', 'Industrials'], ['HON', 'Honeywell', 'Industrials'], ['UPS', 'UPS', 'Industrials'], ['BA', 'Boeing', 'Industrials'], ['GE', 'GE Aerospace', 'Industrials'],
  ['LMT', 'Lockheed Martin', 'Industrials'], ['DE', 'Deere', 'Industrials'],
  ['NEE', 'NextEra Energy', 'Utilities'], ['DUK', 'Duke Energy', 'Utilities'], ['LIN', 'Linde', 'Materials'], ['SHW', 'Sherwin Williams', 'Materials'],
  // More US shares from the S and P 500: long listed (before 2021), US filers of accounts, plain letter tickers, no foreign listings. Added 2026-11-02.
  ['ACN', 'Accenture', 'Technology'], ['INTU', 'Intuit', 'Technology'], ['NOW', 'ServiceNow', 'Technology'], ['AMAT', 'Applied Materials', 'Technology'], ['LRCX', 'Lam Research', 'Technology'], ['KLAC', 'KLA', 'Technology'],
  ['MU', 'Micron Technology', 'Technology'], ['ADI', 'Analog Devices', 'Technology'], ['SNPS', 'Synopsys', 'Technology'], ['CDNS', 'Cadence Design Systems', 'Technology'], ['PANW', 'Palo Alto Networks', 'Technology'],
  ['FTNT', 'Fortinet', 'Technology'], ['MCHP', 'Microchip Technology', 'Technology'], ['APH', 'Amphenol', 'Technology'],
  ['TMUS', 'T Mobile US', 'Communication'], ['CHTR', 'Charter Communications', 'Communication'], ['EA', 'Electronic Arts', 'Communication'], ['TTWO', 'Take Two Interactive', 'Communication'],
  ['BKNG', 'Booking Holdings', 'Consumer discretionary'], ['TJX', 'TJX Companies', 'Consumer discretionary'], ['ORLY', 'OReilly Automotive', 'Consumer discretionary'], ['MAR', 'Marriott International', 'Consumer discretionary'],
  ['HLT', 'Hilton Worldwide', 'Consumer discretionary'], ['CMG', 'Chipotle Mexican Grill', 'Consumer discretionary'], ['YUM', 'Yum Brands', 'Consumer discretionary'], ['ROST', 'Ross Stores', 'Consumer discretionary'],
  ['DHI', 'DR Horton', 'Consumer discretionary'], ['GM', 'General Motors', 'Consumer discretionary'], ['F', 'Ford Motor', 'Consumer discretionary'], ['EBAY', 'eBay', 'Consumer discretionary'], ['UBER', 'Uber Technologies', 'Consumer discretionary'],
  ['MO', 'Altria', 'Consumer staples'], ['KMB', 'Kimberly Clark', 'Consumer staples'], ['GIS', 'General Mills', 'Consumer staples'], ['KHC', 'Kraft Heinz', 'Consumer staples'], ['STZ', 'Constellation Brands', 'Consumer staples'],
  ['KDP', 'Keurig Dr Pepper', 'Consumer staples'], ['SYY', 'Sysco', 'Consumer staples'], ['KR', 'Kroger', 'Consumer staples'], ['HSY', 'Hershey', 'Consumer staples'], ['TGT', 'Target', 'Consumer staples'], ['DG', 'Dollar General', 'Consumer staples'],
  ['BLK', 'BlackRock', 'Financials'], ['SCHW', 'Charles Schwab', 'Financials'], ['C', 'Citigroup', 'Financials'], ['USB', 'US Bancorp', 'Financials'], ['PNC', 'PNC Financial', 'Financials'], ['COF', 'Capital One', 'Financials'],
  ['MET', 'MetLife', 'Financials'], ['AIG', 'American International Group', 'Financials'], ['CB', 'Chubb', 'Financials'], ['PGR', 'Progressive', 'Financials'], ['ICE', 'Intercontinental Exchange', 'Financials'],
  ['CME', 'CME Group', 'Financials'], ['SPGI', 'S and P Global', 'Financials'], ['MCO', 'Moodys', 'Financials'],
  ['DHR', 'Danaher', 'Healthcare'], ['ISRG', 'Intuitive Surgical', 'Healthcare'], ['SYK', 'Stryker', 'Healthcare'], ['BSX', 'Boston Scientific', 'Healthcare'], ['MDT', 'Medtronic', 'Healthcare'], ['ZTS', 'Zoetis', 'Healthcare'],
  ['VRTX', 'Vertex Pharmaceuticals', 'Healthcare'], ['REGN', 'Regeneron', 'Healthcare'], ['GILD', 'Gilead Sciences', 'Healthcare'], ['BMY', 'Bristol Myers Squibb', 'Healthcare'], ['CVS', 'CVS Health', 'Healthcare'],
  ['CI', 'Cigna', 'Healthcare'], ['ELV', 'Elevance Health', 'Healthcare'], ['MCK', 'McKesson', 'Healthcare'], ['BDX', 'Becton Dickinson', 'Healthcare'],
  ['EOG', 'EOG Resources', 'Energy'], ['PSX', 'Phillips 66', 'Energy'], ['MPC', 'Marathon Petroleum', 'Energy'], ['VLO', 'Valero Energy', 'Energy'], ['OXY', 'Occidental Petroleum', 'Energy'], ['KMI', 'Kinder Morgan', 'Energy'], ['WMB', 'Williams Companies', 'Energy'],
  ['RTX', 'RTX', 'Industrials'], ['NOC', 'Northrop Grumman', 'Industrials'], ['GD', 'General Dynamics', 'Industrials'], ['ETN', 'Eaton', 'Industrials'], ['EMR', 'Emerson Electric', 'Industrials'], ['ITW', 'Illinois Tool Works', 'Industrials'],
  ['MMM', '3M', 'Industrials'], ['CSX', 'CSX', 'Industrials'], ['NSC', 'Norfolk Southern', 'Industrials'], ['UNP', 'Union Pacific', 'Industrials'], ['FDX', 'FedEx', 'Industrials'], ['WM', 'Waste Management', 'Industrials'],
  ['PH', 'Parker Hannifin', 'Industrials'], ['CMI', 'Cummins', 'Industrials'],
  ['SO', 'Southern Company', 'Utilities'], ['D', 'Dominion Energy', 'Utilities'], ['AEP', 'American Electric Power', 'Utilities'], ['EXC', 'Exelon', 'Utilities'], ['SRE', 'Sempra', 'Utilities'], ['XEL', 'Xcel Energy', 'Utilities'],
  ['APD', 'Air Products', 'Materials'], ['ECL', 'Ecolab', 'Materials'], ['NEM', 'Newmont', 'Materials'], ['FCX', 'Freeport McMoRan', 'Materials'], ['DOW', 'Dow', 'Materials'],
  ['PLD', 'Prologis', 'Real estate'], ['AMT', 'American Tower', 'Real estate'], ['EQIX', 'Equinix', 'Real estate'], ['SPG', 'Simon Property Group', 'Real estate'], ['O', 'Realty Income', 'Real estate'], ['PSA', 'Public Storage', 'Real estate'],
  // Large, liquid FTSE 100 shares priced above one pound. Prices are in pence. Quote spread is an assumption, like the US one.
  ['HSBA.L', 'HSBC', 'Financials'], ['BARC.L', 'Barclays', 'Financials'], ['NWG.L', 'NatWest', 'Financials'], ['STAN.L', 'Standard Chartered', 'Financials'], ['LGEN.L', 'Legal and General', 'Financials'],
  ['PRU.L', 'Prudential', 'Financials'], ['AV.L', 'Aviva', 'Financials'], ['LSEG.L', 'London Stock Exchange Group', 'Financials'], ['SHEL.L', 'Shell', 'Energy'], ['BP.L', 'BP', 'Energy'],
  ['AZN.L', 'AstraZeneca', 'Healthcare'], ['GSK.L', 'GSK', 'Healthcare'], ['ULVR.L', 'Unilever', 'Consumer staples'], ['DGE.L', 'Diageo', 'Consumer staples'], ['BATS.L', 'British American Tobacco', 'Consumer staples'],
  ['RKT.L', 'Reckitt', 'Consumer staples'], ['TSCO.L', 'Tesco', 'Consumer staples'], ['RIO.L', 'Rio Tinto', 'Materials'], ['AAL.L', 'Anglo American', 'Materials'], ['GLEN.L', 'Glencore', 'Materials'],
  ['RR.L', 'Rolls Royce', 'Industrials'], ['BA.L', 'BAE Systems', 'Industrials'], ['REL.L', 'RELX', 'Industrials'], ['EXPN.L', 'Experian', 'Industrials'], ['HLMA.L', 'Halma', 'Industrials'],
  ['NG.L', 'National Grid', 'Utilities'], ['SSE.L', 'SSE', 'Utilities'], ['NXT.L', 'Next', 'Consumer discretionary'], ['SGE.L', 'Sage Group', 'Technology'],
  // More London shares (FTSE 100 and large FTSE 250), above one pound, plain letter codes. Any the data provider cannot confirm in pence is left out when the run starts. Added 2026-11-02.
  ['SDR.L', 'Schroders', 'Financials'], ['III.L', '3i Group', 'Financials'], ['PHNX.L', 'Phoenix Group', 'Financials'], ['ADM.L', 'Admiral Group', 'Financials'], ['MNG.L', 'M and G', 'Financials'],
  ['STJ.L', 'St Jamess Place', 'Financials'], ['ICG.L', 'Intermediate Capital Group', 'Financials'],
  ['BKG.L', 'Berkeley Group', 'Consumer discretionary'], ['PSN.L', 'Persimmon', 'Consumer discretionary'], ['TW.L', 'Taylor Wimpey', 'Consumer discretionary'], ['BDEV.L', 'Barratt Redrow', 'Consumer discretionary'],
  ['KGF.L', 'Kingfisher', 'Consumer discretionary'], ['MKS.L', 'Marks and Spencer', 'Consumer discretionary'], ['WTB.L', 'Whitbread', 'Consumer discretionary'], ['AUTO.L', 'Auto Trader', 'Consumer discretionary'], ['ENT.L', 'Entain', 'Consumer discretionary'],
  ['ABF.L', 'Associated British Foods', 'Consumer staples'], ['SBRY.L', 'Sainsbury', 'Consumer staples'], ['CCH.L', 'Coca Cola HBC', 'Consumer staples'],
  ['SMIN.L', 'Smiths Group', 'Industrials'], ['IMI.L', 'IMI', 'Industrials'], ['WEIR.L', 'Weir Group', 'Industrials'], ['BNZL.L', 'Bunzl', 'Industrials'], ['ITRK.L', 'Intertek', 'Industrials'], ['AHT.L', 'Ashtead', 'Industrials'],
  ['SPX.L', 'Spirax', 'Industrials'], ['DCC.L', 'DCC', 'Industrials'], ['RTO.L', 'Rentokil Initial', 'Industrials'], ['IAG.L', 'International Airlines Group', 'Industrials'], ['EZJ.L', 'easyJet', 'Industrials'],
  ['WPP.L', 'WPP', 'Communication'], ['PSON.L', 'Pearson', 'Communication'], ['INF.L', 'Informa', 'Communication'], ['RMV.L', 'Rightmove', 'Communication'],
  ['SGRO.L', 'Segro', 'Real estate'], ['LAND.L', 'Land Securities', 'Real estate'], ['BLND.L', 'British Land', 'Real estate'],
  ['UU.L', 'United Utilities', 'Utilities'], ['SVT.L', 'Severn Trent', 'Utilities'], ['PNN.L', 'Pennon', 'Utilities'], ['CNA.L', 'Centrica', 'Utilities'],
  ['HIK.L', 'Hikma', 'Healthcare'], ['SN.L', 'Smith and Nephew', 'Healthcare'],
  ['MNDI.L', 'Mondi', 'Materials'], ['CRDA.L', 'Croda', 'Materials'], ['JMAT.L', 'Johnson Matthey', 'Materials'], ['ANTO.L', 'Antofagasta', 'Materials'], ['FRES.L', 'Fresnillo', 'Materials']];
  // Left out: Compass Group (CPG) and InterContinental Hotels (IHG). EODHD's instrument list gave their currency as USD, so their pence quote could not be confirmed (2026-10-31).
// A run is only valid for the list and history length it began with; anything else must be deleted and restarted by the owner.
const sigOf = src => E.short({ list: UNIVERSE.map(u => u[0]), range: RANGE, v: 2, ...(src === 'eodhd' ? { src } : {}) }); // v2: company accounts data joined the scores, so a v1 run is a different experiment
export const SIGNATURE = sigOf('yahoo'); // a run on another price source is a different run: its signature differs, so the stored one must be deleted first
// Which feed decides prices. Yahoo is the default; PRICE_SOURCE=eodhd (with EODHD_API_KEY) moves to the licensed one, and Yahoo becomes the cross check.
// The shares a run actually uses. Before the first fetch succeeds this is every candidate in the list above; once it has, the ones that passed are frozen in the
// database, so one share that cannot be used (unknown ticker, history too short, quoted in pounds) is left out and recorded instead of blocking all the others.
export function activeUniverse(db) {
  const m = db.prepare("select value from shadow_meta where name='universe'").get()?.value;
  if (!m) return UNIVERSE;
  const keep = new Set(JSON.parse(m)); return UNIVERSE.filter(u => keep.has(u[0]));
}
export const setActive = (db, symbols) => db.prepare("insert or replace into shadow_meta values('universe', ?)").run(JSON.stringify(symbols));
export const leftOut = db => { try { return db.prepare('select symbol, reason from shadow_dropped order by symbol').all(); } catch { return []; } };
export const LEFT_OUT_MAX = 0.15; // more than this share of the list left out means something systemic (a plan without London, a bad key), so the fetch refuses instead
const PERMANENT = /^(STALE|HTTP_404|SPLITS_HTTP_404|TOO_SHORT|NO_DATA|BAD_PRICE|BAD_SYMBOL|BAD_SPLIT|NO_VOLUME|OHLC|JUMP|GAP|ORDER|UNSUPPORTED_CURRENCY|NOT_EQUITY|NOT_ON_EODHD|UK_UNIT_NOT_PENCE|HISTORY_STARTS)/;
export const source = () => process.env.PRICE_SOURCE === 'eodhd' ? 'eodhd' : 'yahoo';
const cfg = { mode: SHADOW_MODE, capital: CAPITAL, seed: 0, scenario: null, minEdgePct: 0 };
export const PAPER_CFG = cfg; // the long history check runs the same rules
const r4 = x => Math.round(x * 1e4) / 1e4;

export function init(db) {
  db.exec(`create table if not exists shadow_bars(symbol text not null, date text not null, o real, h real, l real, c real, v real, primary key(symbol, date));
    create table if not exists shadow_fetch(id integer primary key autoincrement, symbol text, fetched text, sha text, asof text, bars integer);
    create table if not exists shadow_state(id integer primary key check(id = 1), json text not null);
    create table if not exists shadow_meta(name text primary key, value text not null);
    create table if not exists shadow_events(symbol text primary key, fetched text not null, json text not null);
    create table if not exists shadow_moves(symbol text not null, date text not null, move real not null, seen text not null, primary key(symbol, date));
    create table if not exists shadow_dividends(symbol text not null, date text not null, amount real not null, primary key(symbol, date));
    create table if not exists shadow_adjustments(id integer primary key autoincrement, at text not null, symbol text not null, split_date text not null, factor real not null);
    create table if not exists shadow_revisions(symbol text not null, date text not null, was real not null, now real not null, seen text not null, primary key(symbol, date));
    create table if not exists shadow_dropped(symbol text primary key, reason text not null, at text not null);
    create table if not exists shadow_facts_issue(symbol text primary key, at text not null, issue text not null);
    create table if not exists shadow_events_issue(symbol text primary key, at text not null, issue text not null);
    create table if not exists shadow_bars_yahoo(symbol text not null, date text not null, o real, h real, l real, c real, v real, primary key(symbol, date));
    create table if not exists shadow_facts(symbol text primary key, fetched text not null, sha text, latest text, json text not null);`);
  Eodhd.init(db);
}

// Is the share held in the paper portfolio, or does it have a buy or stop order still open? A split would change those share counts, so history is not re-based then.
const heldOrQueued = (db, sym) => { const s = load(db); return !!s && (!!s.positions?.[sym] || (s.orders ?? []).some(o => o.symbol === sym && (o.state === 'PENDING' || o.state === 'RESTING'))); };

// Fetch every symbol. All or nothing: one failed check anywhere and nothing is stored.
export async function refresh(db, { fetchImpl, eodhdFetch, eodhdKey, now = Date.now(), source: src = source(), windowYears = 5 } = {}) {
  const eod = src === 'eodhd', key = eodhdKey ?? process.env.EODHD_API_KEY;
  if (eod && !key) return { ok: false, issues: ['NO_EODHD_KEY: PRICE_SOURCE is eodhd but EODHD_API_KEY is not set'] };
  const first = !db.prepare('select 1 x from shadow_bars limit 1').get() && !db.prepare("select 1 x from shadow_meta where name='universe'").get(); // the very first fetch decides who is in
  const candidates = (first ? UNIVERSE : activeUniverse(db)).map(u => u[0]), drop = []; // [symbol, reason] left out on the first fetch only
  if (eod && candidates.some(isUK)) { // before any prices: every London share must exist at EODHD and be quoted in pence
    const cur = await Eodhd.fetchCurrencies('LSE', { key, fetchImpl: eodhdFetch });
    if (!cur.ok) return { ok: false, issues: [`LSE_LIST: ${cur.issue}`, 'UK_UNITS_UNVERIFIED: could not read the London instrument list from EODHD, so pence against pounds cannot be checked. Check the EODHD plan includes the London exchange.'] };
    const bad = candidates.filter(isUK).map(s => { const c = cur.currencies.get(Eodhd.parts(s)[0]); return !c ? [s, 'NOT_ON_EODHD'] : Eodhd.PENCE.has(c) ? null : [s, `UK_UNIT_NOT_PENCE(${c})`]; }).filter(Boolean);
    if (bad.length && !first) return { ok: false, issues: bad.map(([s, why]) => `${s}: ${why}`) };
    drop.push(...bad);
  }
  const dropSet = () => new Set(drop.map(d => d[0]));
  const got = {}, issues = [], syms = [...candidates.filter(s => !dropSet().has(s)), FX], wait = ms => new Promise(ok => setTimeout(ok, (eod ? eodhdFetch : fetchImpl) ? 0 : ms)); // tests pass a fetch and skip the waits
  const one = async sym => { // up to three tries, only for temporary trouble; a failed price check is never retried
    for (let t = 1; ; t++) {
      const fx = sym === FX, r = eod ? await Eodhd.fetchPrimary(fx ? 'GBPUSD' : sym, { fx, key, fetchImpl: eodhdFetch, now, rules: { minBars: MIN_HISTORY, maxJump: fx ? .1 : .5 } })
        : await fetchBars(sym, { fetchImpl, now, range: RANGE, kind: fx ? 'fx' : 'equity', minBars: MIN_HISTORY, maxJump: fx ? .1 : .5 });
      if (r.ok || t === 3 || !r.issues.some(i => /^HTTP_(429|5\d\d)$|^(NETWORK|TIMEOUT)$/.test(i))) return r;
      await wait((r.issues.some(i => /429/.test(i)) ? 5000 : 1500) * t); // a refusal for going too fast needs a longer pause than a hiccup
    }
  };
  let next = 0; // three at a time, gently, for the unofficial feed; eight for the licensed one, which allows it
  const startLimit = new Date(now - windowYears * 365 * 864e5 + 100 * 864e5).toISOString().slice(0, 10); // a share that began trading after this would cut every other share's history short
  await Promise.all(Array.from({ length: eod ? 5 : 3 }, async () => { // the licensed feed allows about 1000 requests a minute and each share takes two, so five at a time with a short pause stays well under
    while (next < syms.length) {
      const sym = syms[next++], r = await one(sym);
      if (r.ok && first && sym !== FX && r.bars[0].date > startLimit) drop.push([sym, `HISTORY_STARTS ${r.bars[0].date}, too late for a five year window`]);
      else if (r.ok) got[sym] = r;
      else if (first && sym !== FX && r.issues.every(i => PERMANENT.test(i))) drop.push([sym, r.issues.join(' ')]);
      else issues.push(`${sym}: ${r.issues.join(' ')}`);
      await wait(eod ? 60 : 200);
    }
  }));
  if (issues.length) return { ok: false, issues: issues.sort() };
  if (first && drop.length > Math.ceil(candidates.length * LEFT_OUT_MAX)) return { ok: false, issues: [`TOO_MANY_LEFT_OUT: ${drop.length} of ${candidates.length} shares cannot be used, which looks like a problem with the plan or the key, not with single shares. Nothing was stored.`, ...drop.map(([s, why]) => `${s}: ${why}`).sort().slice(0, 20)] };
  const old = db.prepare('select date, c from shadow_bars where symbol=?');
  const replaced = []; // shares whose history the provider rewrote with no split to explain it: we take the provider's version for that share alone, rather than let one share stop every fetch
  const rebase = new Map(); // shares whose whole history is replaced because a split explains the change
  const revised = []; // small corrections to old days: we keep what we stored (inserts ignore existing days), and record that the feed now says otherwise
  for (const [sym, r] of Object.entries(got)) { // history we already hold must not have changed in a way a split explains or a recent day shows
    const mine = new Map(old.all(sym).map(x => [x.date, x.c])), recent = r.bars.at(-REVISION_RECENT)?.date ?? '';
    const diffs = r.bars.map(b => { const c = mine.get(b.date); return c == null ? null : { sym, date: b.date, was: c, now: r4(b.c), rel: Math.abs(r4(b.c) / c - 1) }; }).filter(x => x && x.rel > .001);
    if (!diffs.length) continue;
    const lastDate = r.bars.at(-1).date;
    // A correction touches a few days; a split or rights issue moves every earlier day. So the days that differ by more than the everyday amount are counted: five or fewer, each under 5 percent, is a set of corrections (London closes are restated like this every few weeks).
    const base = x => x.date < recent ? REVISION_TOLERATED : REVISION_RECENT_TOLERATED, few = diffs.filter(x => x.rel >= base(x)).length <= REVISION_ISOLATED_DAYS;
    if (diffs.every(x => x.rel < base(x) || (few && x.rel < REVISION_ISOLATED))) { revised.push(...diffs); continue; } // yesterday's close restated is the most common case of all, so the newest stored day is treated like any recent day // not a split, not recent: a data correction, and 2022 is not today
    const sp = eod ? Eodhd.explainSplit(mine, r.bars, r.splits ?? []) : null;
    const worst = diffs.reduce((w, x) => x.rel > w.rel ? x : w);
    if (!sp && sym !== FX) replaced.push({ sym, diffs, msg: `${sym}: history replaced, worst ${worst.date} (${(worst.rel * 100).toFixed(1)} percent, ${diffs.length} day${diffs.length === 1 ? '' : 's'} differ)` });
    else if (!sp) issues.push(`${sym}: DATA_REVISED@${worst.date} (${(worst.rel * 100).toFixed(1)} percent, ${diffs.length} day${diffs.length === 1 ? '' : 's'} differ)`); // the worst day and how many, so the reason can be read from the alert
    else if (heldOrQueued(db, sym)) issues.push(`${sym}: SPLIT_WHILE_HELD (${sp.factor}:1 on ${sp.date}). The paper portfolio holds or is about to buy this share, and a split would change its share count. Close it first, or delete the run and start again.`);
    else rebase.set(sym, sp);
  }
  if (replaced.length > REPLACE_MAX) issues.push(...replaced.map(x => x.msg.replace(': history replaced, worst ', ': DATA_REVISED@') + '. Too many shares revised at once to accept'));
  if (issues.length) return { ok: false, issues };
  for (const x of replaced) revised.push(...x.diffs);
  const swap = new Set(replaced.map(x => x.sym));
  // New days only: a big one day move that no split explains (bars are already split adjusted) may be a spin-off, rights issue or bad data. Flagged, never changed.
  const moves = [];
  for (const [sym, r] of Object.entries(got)) {
    const last = db.prepare('select max(date) d from shadow_bars where symbol=?').get(sym).d; if (!last) continue; // the first fetch has no "new" days
    for (let i = 1; i < r.bars.length; i++) { const b = r.bars[i], p = r.bars[i - 1]; if (b.date > last && Math.abs(b.c / p.c - 1) > MOVE_FLAG) moves.push([sym, b.date, b.c / p.c - 1]); }
  }
  const ins = db.prepare('insert or ignore into shadow_bars values(?,?,?,?,?,?,?)'), flag = db.prepare('insert or ignore into shadow_moves values(?,?,?,?)'), replace = db.prepare('insert or replace into shadow_bars values(?,?,?,?,?,?,?)'), adj = db.prepare('insert into shadow_adjustments(at, symbol, split_date, factor) values(?,?,?,?)'), older = db.prepare('update shadow_bars set o = round(o / ?, 4), h = round(h / ?, 4), l = round(l / ?, 4), c = round(c / ?, 4), v = v * ? where symbol = ? and date < ?'), log = db.prepare('insert into shadow_fetch(symbol,fetched,sha,asof,bars) values(?,?,?,?,?)');
  db.exec('begin');
  try {
    db.prepare("insert or ignore into shadow_meta values('signature', ?)").run(sigOf(src));
    if (first) { // freeze who is in, and keep why the others are out
      setActive(db, candidates.filter(s => !dropSet().has(s)));
      for (const [s, why] of drop) db.prepare('insert or replace into shadow_dropped values(?,?,?)').run(s, String(why).slice(0, 200), new Date(now).toISOString());
    }
    for (const [sym, date, move] of moves) flag.run(sym, date, move, new Date(now).toISOString());
    for (const x of revised) db.prepare('insert or replace into shadow_revisions values(?,?,?,?,?)').run(x.sym, x.date, x.was, x.now, new Date(now).toISOString());
    for (const [sym, r] of Object.entries(got)) { const put = rebase.has(sym) || swap.has(sym) ? replace : ins;
      if (rebase.has(sym)) { const sp = rebase.get(sym); adj.run(new Date(now).toISOString(), sym, sp.date, sp.factor); older.run(sp.factor, sp.factor, sp.factor, sp.factor, sp.factor, sym, r.bars[0].date); } // days that fell off the front of the new window are scaled in place, so no history is left in the old units
      for (const b of r.bars) put.run(sym, b.date, r4(b.o), r4(b.h), r4(b.l), r4(b.c), b.v); log.run(sym, new Date(now).toISOString(), r.sha, r.asOf, r.bars.length); }
    db.exec('commit');
  } catch (e) { db.exec('rollback'); throw e; }
  return { ok: true, leftOut: drop.length, replaced: replaced.map(x => x.msg) };
}

// Engine data shape from stored bars: only sessions present for every share and the exchange rate.
// table, universe and minHistory let the research only long history reuse this with its own bars; the paper run uses the defaults.
let dataMemo = null; // the paper run's data, rebuilt only when bars, accounts or the share list change: building 250 shares takes seconds and several screens ask for it
export function buildData(db, { table = 'shadow_bars', universe = activeUniverse(db), minHistory = MIN_HISTORY } = {}) {
  const std = table === 'shadow_bars';
  // "structure" is everything that could change an already scored day: who is in, any split re-basing, and the accounts data. New bars alone do not change it.
  const structure = std ? E.short({ u: universe.map(u => u[0]), adj: db.prepare('select count(*) n from shadow_adjustments').get().n, rev: db.prepare('select count(*) n from shadow_revisions').get().n, facts: db.prepare('select group_concat(sha) s from shadow_facts').get().s ?? '' }) : null;
  const key = std ? structure + '|' + JSON.stringify(db.prepare('select count(*) n, max(date) d from shadow_bars').get()) + '|' + db.prepare('select count(*) n from shadow_dividends').get().n : null;
  if (std && dataMemo?.db === db && dataMemo.key === key) return dataMemo.D;
  const by = {};
  for (const x of db.prepare(`select * from ${table} order by date`).all()) (by[x.symbol] ??= new Map()).set(x.date, x);
  const syms = [...universe.map(u => u[0]), FX];
  if (!syms.every(s => by[s])) return null;
  const dates = [...by[FX].keys()].filter(d => syms.every(s => by[s].has(d))).sort();
  if (dates.length < minHistory) return null;
  const facts = new Map(db.prepare('select symbol, json from shadow_facts').all().map(r => [r.symbol, JSON.parse(r.json)]));
  const divs = new Map(); try { for (const r of db.prepare(`select symbol, date, amount from ${std ? 'shadow_dividends' : 'research_dividends'}`).all()) (divs.get(r.symbol) ?? divs.set(r.symbol, {}).get(r.symbol))[r.date] = r.amount; } catch { /* no dividends stored yet */ }
  const insts = universe.map(([t, name, sector]) => {
    const uk = isUK(t);
    const bars = dates.map(d => { const b = by[t].get(d); return { o: b.o, h: b.h, l: b.l, c: b.c, v: b.v }; });
    const fund = facts.has(t) ? buildFund(facts.get(t), dates, bars.map(b => b.c)) : []; // accounts known before each day, with that day's close in the ratios
    return { t, name, mkt: uk ? 'UK' : 'US', sector, p0: bars[0].c, beta: 1, spread: uk ? SPREAD_BP_UK : SPREAD_BP, ccy: uk ? 'GBX' : 'USD', mic: uk ? 'XLON' : 'XNAS', bars, fund, ind: E.indicators(bars), divs: uk ? null : divs.get(t) ?? null }; // London dividends are left out: their unit (pence or pounds) is not checked
  });
  const fx = dates.map(d => 1 / by[FX].get(d).c); // pounds per dollar; the feed quotes dollars per pound
  const g = (x, d) => x.mkt === 'UK' ? .01 : fx[d]; // pounds per price unit: pence for London shares, dollars for US ones
  const index = dates.map((_, d) => insts.reduce((a, x) => a + x.bars[d].c * g(x, d) / (x.p0 * g(x, 0)), 0) / insts.length);
  const D = { insts, fx, index, spreadMult: 1, dates, total: dates.length, live: true, structure };
  if (std) dataMemo = { db, key, D };
  return D;
}

export const load = db => { const r = db.prepare('select json from shadow_state where id=1').get(); return r ? JSON.parse(r.json) : null; };
const save = (db, s) => { const { data, ...rest } = s; db.prepare('insert into shadow_state values(1,?) on conflict(id) do update set json=excluded.json').run(JSON.stringify(rest)); };

// Fetch, then step the paper portfolio through every new session. First run starts on the latest session: no backfilled trades.
// True when stored data belongs to a different share list or history length than this code uses.
export const stale = db => db.prepare('select count(*) n from shadow_bars').get().n > 0 && db.prepare("select value from shadow_meta where name='signature'").get()?.value !== sigOf(source());

export async function update(db, opts = {}) {
  if (stale(db)) return { ok: false, issues: ['SHARE_LIST_CHANGED: the stored run used a different list of shares or history length. Delete the stored prices and start again.'] };
  const eod = (opts.source ?? source()) === 'eodhd', r = await refresh(db, opts);
  if (eod) { // how much of today's allowance is used, and on a failure the plain reason first
    try { const u = await Eodhd.fetchUsage({ key: opts.eodhdKey, fetchImpl: opts.eodhdFetch }); if (u.ok) db.prepare("insert or replace into shadow_meta values('eodhd_usage', ?)").run(JSON.stringify(u)); } catch { /* informational only */ }
    if (!r.ok) { const why = Eodhd.explainIssues(r.issues ?? []); if (why) r.issues = [why, ...r.issues]; }
  }
  if (!r.ok) return r;
  let accounts; try { accounts = await refreshFacts(db, opts); } catch (e) { accounts = { ran: true, fetched: 0, failed: ['ERROR: ' + String(e.message).slice(0, 120)] }; } // never blocks the price update
  try { await refreshEvents(db, opts); } catch { /* earnings dates are advisory; never block the price update */ }
  try { // the other feed is for comparison only; never block the price update
    if ((opts.source ?? source()) === 'eodhd') await refreshYahoo(db, activeUniverse(db).map(u => u[0]), opts);
    else if (process.env.EODHD_API_KEY || opts.eodhdKey) await Eodhd.refresh(db, activeUniverse(db).map(u => u[0]), { fetchImpl: opts.eodhdFetch, key: opts.eodhdKey, now: opts.now });
  } catch { /* ignored on purpose */ }
  if (eod) { try { await refreshDividends(db, activeUniverse(db).map(u => u[0]).filter(s => !isUK(s)), opts); } catch { /* dividends are informational for the comparison and the cash: never block the price update */ } }
  const D = buildData(db);
  if (!D) return { ok: false, issues: ['NOT_ENOUGH_HISTORY'] };
  let s = load(db);
  if (!s) s = E.createSim(cfg, D, D.total - 1);
  else if (s.data = D, s.nav.at(-1).date !== D.dates[s.cursor - 1]) return { ok: false, issues: ['STATE_DOES_NOT_MATCH_STORED_DATA'] };
  let steps = 0; while (E.stepDay(s)) steps++;
  save(db, s);
  return { ok: true, steps, asOf: D.dates.at(-1), accounts, replaced: r.replaced ?? [] };
}
export const reset = db => db.exec('delete from shadow_state; delete from shadow_bars; delete from shadow_bars_yahoo; delete from shadow_bars_eodhd; delete from shadow_eodhd_issue; delete from shadow_fetch; delete from shadow_meta; delete from shadow_adjustments; delete from shadow_moves; delete from shadow_dropped; delete from shadow_revisions; delete from shadow_dividends;');

// Dividends for the US shares, three at a time; a share that fails keeps what it had. The whole list is replaced per share so a corrected amount is picked up.
export async function refreshDividends(db, symbols, { eodhdKey, eodhdFetch, now = Date.now() } = {}) {
  const from = new Date(now - 6 * 365 * 864e5).toISOString().slice(0, 10), del = db.prepare('delete from shadow_dividends where symbol=?'), put = db.prepare('insert or replace into shadow_dividends values(?,?,?)'); let next = 0, failed = 0;
  await Promise.all([0, 1, 2].map(async () => { while (next < symbols.length) {
    const sym = symbols[next++], r = await Eodhd.fetchDividends(Eodhd.parts(sym)[0], { key: eodhdKey, fetchImpl: eodhdFetch, from });
    if (!r.ok) { failed++; continue; }
    db.exec('begin'); try { del.run(sym); for (const x of r.divs) put.run(sym, x.date, x.amount); db.exec('commit'); } catch (e) { db.exec('rollback'); throw e; }
    await new Promise(ok => setTimeout(ok, eodhdFetch ? 0 : 60));
  } }));
  return { failed };
}

// Yahoo as the cross check once EODHD decides prices. Lenient on purpose: its job is to show disagreement, not to refuse. A share it cannot give is simply missing from the comparison.
export async function refreshYahoo(db, symbols, { fetchImpl, now = Date.now() } = {}) {
  const put = db.prepare('insert or replace into shadow_bars_yahoo values(?,?,?,?,?,?,?)'); let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => { while (next < symbols.length) { // six at a time: about 250 shares have to be checked within the same request
    const sym = symbols[next++], r = await fetchBars(sym, { fetchImpl, now, range: RANGE, minBars: 1, maxJump: 1e9 });
    if (r.bars.length) { db.exec('begin'); try { for (const b of r.bars) put.run(sym, b.date, b.o, b.h, b.l, b.c, b.v); db.exec('commit'); } catch (e) { db.exec('rollback'); throw e; } }
    await new Promise(ok => setTimeout(ok, fetchImpl ? 0 : 100));
  } }));
}

// Everything the screen needs, in the shapes the existing tables already use. Money is integer pence, prices are dollars.
export function view(db) {
  if (stale(db)) return { exists: false, stale: true, universe: UNIVERSE.map(u => u[1]) };
  const s = load(db), D = s && buildData(db);
  if (!s || !D) return { exists: false, universe: UNIVERSE.map(u => u[1]) };
  s.data = D;
  const d = s.cursor - 1, pos = E.holdings(s, d), nav = s.cash + pos, cap = CAPITAL * 100;
  const prov = db.prepare('select symbol, fetched, sha, asof, bars from shadow_fetch where id in (select max(id) from shadow_fetch group by symbol) order by symbol').all();
  return { exists: true, mode: SHADOW_MODE, revisions: (() => { try { return db.prepare('select count(*) n from shadow_revisions').get().n; } catch { return 0; } })(), leftOut: leftOut(db), moves: db.prepare('select symbol, date, move from shadow_moves order by date desc, symbol limit 10').all(), usage: (() => { try { return JSON.parse(db.prepare("select value from shadow_meta where name='eodhd_usage'").get()?.value ?? 'null'); } catch { return null; } })(), adjustments: db.prepare('select at, symbol, split_date, factor from shadow_adjustments order by id desc limit 5').all(), source: source() === 'eodhd' ? Eodhd.SOURCE : SOURCE, asOf: D.dates[d], firstDate: D.dates[0], sessions: D.total, regime: s.latest?.regime ?? null, pending: s.cursor >= D.total,
    cash: s.cash, shares: pos, nav, pnl: nav - cap, pnlPct: (nav - cap) / cap * 100, halted: s.halted, costs: s.costs, model: s.model && { ...s.model, w: undefined },
    ranking: s.latest && { date: s.latest.date, regime: s.latest.regime, weights: s.latest.weights, rows: s.latest.rows.map(r => ({ symbol: r.symbol, name: r.name, sector: r.sector, price: r.price, eligible: r.eligible, why: r.why, score: r.score, pred: r.pred, models: r.models, held: !!s.positions[r.symbol] })) },
    positions: Object.values(s.positions).map(p => { const x = D.insts[p.i], v = E.holdings({ ...s, positions: { [p.sym]: p } }, d);
      return { symbol: p.sym, name: x.name, qty: p.qty, entry: p.entry, last: x.bars[d].c, value: v, cost: p.cost, pnl: v - p.cost, stop: p.stop, protection: s.orders.find(o => o.id === p.stopOrder)?.state === 'RESTING' ? 'PROTECTED' : 'UNPROTECTED', held: d - p.fillDay }; }),
    waiting: s.orders.filter(o => o.state === 'PENDING' && o.side === 'BUY').map(o => ({ symbol: o.symbol, qty: o.qty, limit: o.limit, stop: o.stop, decided: o.date })),
    orders: s.orders.slice(-60).reverse(), fills: s.fills.slice(-60).reverse(), closed: s.closed.slice().reverse(), journal: s.journal.slice(-300).reverse(),
    navSeries: s.nav.map(n => [n.date, n.nav, n.bench]), dividends: s.ledger.filter(l => l.kind === 'DIVIDEND').reduce((a, l) => a + l.pence, 0), compare: compare(s.nav), checks: E.checks(s), provenance: prov,
    accounts: { configured: !!process.env.SEC_CONTACT, source: ACCOUNTS_SOURCE, ...accountsInfo(db, D) } };
}

// Company numbers for the SEC: the hand checked table first, then the SEC's own ticker list for the rest, cached in the database and refetched at most once a day.
// Returns a function symbol -> [number, name pattern], or null when the SEC does not list that ticker.
async function resolveCompanies(db, symbols, { edgarFetch, contact, now }) {
  db.exec('create table if not exists sec_company(symbol text primary key, cik integer not null, title text)');
  const names = Object.fromEntries(UNIVERSE.map(u => [u[0], u[1]])), need = symbols.filter(s => !COMPANIES[s]);
  const read = () => new Map(db.prepare('select symbol, cik from sec_company').all().map(r => [r.symbol, r.cik]));
  let known = read();
  const last = Number(db.prepare("select value from shadow_meta where name='sec_list_at'").get()?.value ?? 0);
  if (need.some(s => !known.has(s)) && now - last > 864e5) {
    const r = await fetchTickerList({ fetchImpl: edgarFetch, contact });
    if (r.ok) {
      db.prepare("insert or replace into shadow_meta values('sec_list_at', ?)").run(String(now));
      const put = db.prepare('insert or replace into sec_company values(?,?,?)');
      for (const s of need) { const x = r.map.get(s); if (x) put.run(s, x.cik, x.title); }
      known = read();
    }
  }
  return s => COMPANIES[s] ?? (known.has(s) ? [known.get(s), namePattern(s, names[s])] : null);
}
const sleep = ms => new Promise(ok => setTimeout(ok, ms));

// Company accounts data. Optional and soft: if it cannot be fetched the old facts stay (they are point in time, so they never become wrong,
// only older) and prices still update. Needs SEC_CONTACT so the filings database can see who is asking.
export async function refreshFacts(db, { edgarFetch, contact = process.env.SEC_CONTACT, now = Date.now(), maxAgeMs = 5 * 864e5 } = {}) {
  if (!contact) return { ran: false, reason: 'NO_SEC_CONTACT' };
  const have = new Map(db.prepare('select symbol, fetched from shadow_facts').all().map(r => [r.symbol, Date.parse(r.fetched)]));
  const due = activeUniverse(db).map(u => u[0]).filter(s => !isUK(s)).filter(s => !have.has(s) || now - have.get(s) > maxAgeMs);
  if (!due.length) return { ran: false, reason: 'FRESH' };
  const put = db.prepare('insert into shadow_facts values(?,?,?,?,?) on conflict(symbol) do update set fetched=excluded.fetched, sha=excluded.sha, latest=excluded.latest, json=excluded.json'), failed = [];
  let fetched = 0, next = 0;
  const co = await resolveCompanies(db, due, { edgarFetch, contact, now });
  await Promise.all([0, 1, 2].map(async () => { // three at a time with a pause: the filings database allows 10 requests a second, so stay well under
    while (next < due.length) {
      const s = due[next++], company = co(s), r = company ? await fetchFacts(s, { fetchImpl: edgarFetch, contact, company }) : { ok: false, issue: 'NOT_IN_SEC_LIST' };
      if (r.ok) { put.run(s, new Date(now).toISOString(), r.sha, r.latestFiled, JSON.stringify(r.facts)); db.prepare('delete from shadow_facts_issue where symbol=?').run(s); fetched++; }
      else { failed.push(`${s}: ${r.issue}`); db.prepare('insert or replace into shadow_facts_issue values(?,?,?)').run(s, new Date(now).toISOString(), r.issue); }
      await sleep(edgarFetch ? 0 : 150);
    }
  }));
  return { ran: true, fetched, failed };
}

// Earnings dates, refreshed on the same schedule as the accounts data. Failures are reported, never block anything.
export async function refreshEvents(db, { edgarFetch, contact = process.env.SEC_CONTACT, now = Date.now(), maxAgeMs = 5 * 864e5 } = {}) {
  if (!contact) return { ran: false, reason: 'NO_SEC_CONTACT' };
  const have = new Map(db.prepare('select symbol, fetched from shadow_events').all().map(r => [r.symbol, Date.parse(r.fetched)]));
  const due = activeUniverse(db).map(u => u[0]).filter(s => !isUK(s)).filter(s => !have.has(s) || now - have.get(s) > maxAgeMs);
  if (!due.length) return { ran: false, reason: 'FRESH' };
  const put = db.prepare('insert into shadow_events values(?,?,?) on conflict(symbol) do update set fetched=excluded.fetched, json=excluded.json'), failed = [];
  let fetched = 0, next = 0;
  const co = await resolveCompanies(db, due, { edgarFetch, contact, now });
  await Promise.all([0, 1, 2].map(async () => {
    while (next < due.length) {
      const s = due[next++], company = co(s), r = company ? await fetchEarnings(s, { fetchImpl: edgarFetch, contact, company }) : { ok: false, issue: 'NOT_IN_SEC_LIST' };
      if (r.ok) { put.run(s, new Date(now).toISOString(), JSON.stringify(r.dates)); db.prepare('delete from shadow_events_issue where symbol=?').run(s); fetched++; }
      else { failed.push(`${s}: ${r.issue}`); db.prepare('insert into shadow_events_issue values(?,?,?) on conflict(symbol) do update set at=excluded.at, issue=excluded.issue').run(s, new Date(now).toISOString(), r.issue); }
      await sleep(edgarFetch ? 0 : 150);
    }
  }));
  return { ran: true, fetched, failed };
}
export const eventIssues = db => { try { return new Map(db.prepare('select symbol, issue from shadow_events_issue').all().map(r => [r.symbol, r.issue])); } catch { return new Map(); } };
export const eventDates = db => { try { return new Map(db.prepare('select symbol, json from shadow_events').all().map(r => [r.symbol, JSON.parse(r.json)])); } catch { return new Map(); } };

// The paper portfolio against holding every share equally from the same first day (no trading costs). Percentages computed here so the
// screen only displays them. Worst fall is the deepest drop from an earlier high; average invested is the share of the portfolio in shares.
export function compare(nav) {
  if (!nav || nav.length < 2) return null;
  const ret = k => (nav.at(-1)[k] / nav[0][k] - 1) * 100;
  const fall = k => { let peak = nav[0][k], worst = 0; for (const n of nav) { peak = Math.max(peak, n[k]); worst = Math.max(worst, 1 - n[k] / peak); } return worst * 100; };
  const invested = nav.reduce((a, n) => a + (n.nav > 0 ? (n.pos ?? 0) / n.nav : 0), 0) / nav.length * 100;
  return { days: nav.length - 1, since: nav[0].date, paperPct: ret('nav'), benchPct: ret('bench'), diffPct: ret('nav') - ret('bench'), paperWorstFallPct: fall('nav'), benchWorstFallPct: fall('bench'), avgInvestedPct: invested };
}

// How much of the list has accounts data, and how recent it is.
// For each share whose accounts are missing or thin: the plain reason. Shares with complete ratios are left out.
export function accountsWhy(db, D) {
  const issue = new Map(db.prepare('select symbol, issue from shadow_facts_issue').all().map(r => [r.symbol, r.issue])), stored = new Set(db.prepare('select symbol from shadow_facts').all().map(r => r.symbol)), out = new Map();
  const names = { rg: 'revenue growth', eg: 'profit growth', roic: 'return on capital', lev: 'debt', pe: 'price to earnings', fcf: 'cash flow yield' };
  for (const x of D.insts) {
    const last = x.fund.at(-1), miss = last ? Object.keys(names).filter(k => last[k] == null) : [];
    if (isUK(x.t)) out.set(x.t, 'there is no company accounts source for London shares yet');
    else if (!process.env.SEC_CONTACT && !stored.has(x.t)) out.set(x.t, 'the server has no contact set for the filings database');
    else if (issue.has(x.t)) out.set(x.t, 'could not fetch company accounts: ' + issue.get(x.t));
    else if (!stored.has(x.t)) out.set(x.t, 'company accounts not fetched yet');
    else if (!last) out.set(x.t, 'accounts fetched but no ratios could be built from them');
    else if (miss.length) out.set(x.t, 'accounts on file, but missing ' + miss.map(k => names[k]).join(', '));
  }
  return out;
}
function accountsInfo(db, D) {
  const r = db.prepare('select count(*) n, max(fetched) fetched, max(latest) newest from shadow_facts').get();
  return { have: D.insts.filter(x => x.fund.length).length, of: activeUniverse(db).length, fetched: r.fetched, newest: r.newest };
}

export const feedCompare = db => source() === 'eodhd' ? { ...Eodhd.compare(db, activeUniverse(db).map(u => u[0]), { other: 'shadow_bars_yahoo', firstName: 'EODHD', secondName: 'Yahoo' }) } : Eodhd.compare(db, UNIVERSE.map(u => u[0]));
