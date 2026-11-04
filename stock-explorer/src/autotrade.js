// Automatic practice orders: mirrors the paper portfolio's daily decisions onto the Trading 212 PRACTICE account.
// Imports no broker adapter itself: it is handed a Lifecycle, which only ever talks to the demo endpoint. Everything fails closed:
// off by default, only certified instruments, capped sizes, nothing when halted or when an order result is unknown or data is stale.
// Protection (the sync pass that places stops and reconciles) is separate from permission to open new positions and always runs.
import * as Shadow from './shadow.js';
import { load as loadInstruments, tickerFor as ticker, symbolFor as symbol } from './instruments.js';

const DAY = 864e5, day = t => new Date(t).toISOString().slice(0, 10);
export const WINDOW = { place: [13 * 60, 14 * 60 + 25], market: [13 * 60 + 25, 21 * 60 + 10] }; // minutes after midnight UTC, weekdays only
export const EXIT_DISCOUNT = .97; // exits are limit orders this far below the last close so they fill like market orders

// Is the US market open (weekdays, the window the protection pass uses)?
export function marketOpen(now) {
  const d = new Date(now), dow = d.getUTCDay(), m = d.getUTCHours() * 60 + d.getUTCMinutes();
  return dow >= 1 && dow <= 5 && m >= WINDOW.market[0] && m <= WINDOW.market[1];
}

// Pure: which jobs are due at `now` (epoch ms) given when each last ran. Orders go out just before the US open, one session after the decision,
// exactly when the paper portfolio would fill them. Protection runs every 5 minutes while the market is open, hourly otherwise.
export function due(now, last = {}) {
  const d = new Date(now), dow = d.getUTCDay(), m = d.getUTCHours() * 60 + d.getUTCMinutes(), weekday = dow >= 1 && dow <= 5;
  const open = weekday && m >= WINDOW.market[0] && m <= WINDOW.market[1];
  return { place: weekday && m >= WINDOW.place[0] && m <= WINDOW.place[1] && now - (last.place ?? 0) >= 4 * 60e3, sync: now - (last.sync ?? 0) >= (open ? 5 * 60e3 : 60 * 60e3) };
}

// The next time the order window opens (weekdays, just before the US open). If it is open now, that is now.
export function nextPlaceWindow(now) {
  const d = new Date(now); let day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  for (let i = 0; i < 8; i++, day += DAY) {
    const dow = new Date(day).getUTCDay(); if (dow < 1 || dow > 5) continue;
    const start = day + WINDOW.place[0] * 60e3, end = day + WINDOW.place[1] * 60e3;
    if (now <= end) return { at: new Date(Math.max(start, now)).toISOString(), open: now >= start };
  }
}

export class AutoTrader {
  constructor({ db, lc, maxOrderGbp = 250, maxNewPerDay = 3, now = Date.now }) {
    this.db = db; this.lc = lc; this.maxOrderGbp = maxOrderGbp; this.maxNewPerDay = maxNewPerDay; this.now = now;
    db.exec(`create table if not exists auto_state(name text primary key, value text);
      create table if not exists auto_done(key text primary key, outcome text not null, at integer not null);
      create table if not exists auto_log(id integer primary key autoincrement, at integer not null, kind text not null, key text, detail text);`);
  }
  enabled = () => this.db.prepare("select value from auto_state where name='enabled'").get()?.value === '1';
  setEnabled(on, who = 'owner') { this.db.prepare("insert into auto_state values('enabled',?) on conflict(name) do update set value=excluded.value").run(on ? '1' : '0'); this.log(on ? 'ENABLED' : 'DISABLED', null, who); }
  log(kind, key = null, detail = '') { this.db.prepare('insert into auto_log(at,kind,key,detail) values(?,?,?,?)').run(this.now(), kind, key, String(detail).slice(0, 300)); }
  isDone = key => !!this.db.prepare('select 1 from auto_done where key=?').get(key);
  mark(key, outcome) { this.db.prepare('insert or replace into auto_done values(?,?,?)').run(key, outcome, this.now()); }

  // New decisions from the latest finished paper session. Idempotent: each decision is acted on once, whatever the number of calls.
  async placeNew() {
    if (!this.enabled()) return { skipped: 'OFF' };
    const ex = this.lc.ex, skip = reason => { this.log('SKIP', null, reason); return { skipped: reason }; };
    if (ex.halted()) return skip('HALTED_' + ex.halted());
    if (ex.unknown().length) return skip('UNKNOWN_ORDER');
    const s = Shadow.load(this.db);
    if (!s?.nav?.length) return skip('NO_PAPER_RUN');
    const asOf = s.nav.at(-1).date;
    if ((Date.parse(day(this.now())) - Date.parse(asOf)) / DAY > 4) return skip('STALE_PAPER_DATA');
    const out = [];
    for (const o of s.orders.filter(q => q.state === 'PENDING' && q.side === 'SELL' && q.date === asOf)) { // exits first: they reduce risk
      const key = `auto-exit:${o.date}:${o.symbol}`; if (this.isDone(key)) continue;
      if (o.symbol.endsWith('.L')) { this.mark(key, 'SKIPPED_UK_NOT_SUPPORTED'); continue; }
      const held = this.lc.unprotectedOrHeld().find(h => h.ticker === ticker(o.symbol)), px = s.latest?.rows?.find(r => r.symbol === o.symbol)?.price;
      if (!held) { this.mark(key, 'NOTHING_HELD'); this.log('EXIT_SKIPPED', key, 'the practice account does not hold it'); continue; }
      if (!(px > 0)) continue;
      const r = this.lc.exit({ entry: held.entry, price: Math.round(px * EXIT_DISCOUNT * 100) / 100 });
      this.mark(key, r.state); this.log('EXIT', key, `${r.state} ${o.reason ?? ''}`); out.push({ key, state: r.state });
    }
    let placed = 0;
    for (const o of s.orders.filter(q => q.state === 'PENDING' && q.side === 'BUY' && q.date === asOf)) {
      const key = `auto:${o.date}:${o.symbol}`; if (this.isDone(key)) continue;
      if (o.symbol.endsWith('.L')) { this.mark(key, 'SKIPPED_UK_NOT_SUPPORTED'); this.log('SKIPPED', key, 'London shares are paper only until their practice tickers are verified'); continue; } // US tickers only, so far
      if (placed >= this.maxNewPerDay) { this.mark(key, 'SKIPPED_DAILY_LIMIT'); this.log('SKIPPED', key, 'daily limit of new orders'); continue; }
      if (o.notional / 100 > this.maxOrderGbp) { this.mark(key, 'SKIPPED_OVER_CAP'); this.log('SKIPPED', key, `order £${(o.notional / 100).toFixed(2)} is over the £${this.maxOrderGbp} cap`); continue; }
      const seen = loadInstruments(this.db).get(o.symbol); // a share the broker's own list says is wrong is never traded; no result yet means the certified list alone decides
      if (seen && !seen.ok) { this.mark(key, 'BLOCKED_NOT_VERIFIED'); this.log('BLOCKED', key, 'instrument check: ' + seen.issues.join(', ')); continue; }
      const r = await this.lc.enter({ key, ticker: ticker(o.symbol), quantity: o.qty, price: o.limit, stopPrice: o.stop });
      if (r.state === 'BLOCKED') { // temporary reasons are retried on the next pass; permanent ones are recorded once
        if (!['HALTED', 'UNKNOWN_ORDER', 'CASH_UNVERIFIED_OR_SHORT'].includes(r.reason)) this.mark(key, 'BLOCKED_' + r.reason);
        this.log('BLOCKED', key, r.reason); continue;
      }
      this.mark(key, r.state); placed++; this.log('BUY', key, `${r.state} ${o.qty} ${o.symbol} limit ${o.limit} stop ${o.stop}${r.note ? ' ' + r.note : ''}`); out.push({ key, state: r.state });
    }
    return { placed, results: out, asOf };
  }

  // Protection and bookkeeping: reconcile, record fills, place or repair stops, drive exits. Runs whether or not new orders are allowed.
  async cycle() {
    const book = () => new Map(this.db.prepare('select key, state, type, side, ticker, qty from intents').all().map(r => [r.key, r]));
    const before = book(), halted0 = this.lc.ex.halted(), r = await this.lc.sync(), after = book(), halted1 = this.lc.ex.halted();
    for (const [k, a] of after) { // what changed at the broker during this pass, for the log and the alerts
      const b = before.get(k), what = `${a.qty} ${symbol(a.ticker)}`;
      if (a.state === 'FILLED' && b?.state !== 'FILLED') this.log('FILLED', k, `${a.side === 'BUY' ? 'bought' : 'sold'} ${what}${a.type === 'STOP' ? ' (stop hit)' : ''}`);
      else if (a.type === 'STOP' && a.state === 'ACCEPTED' && !b) this.log('STOP_PLACED', k, `stop for ${what}`);
    }
    if (halted1 && halted1 !== halted0) this.log('HALT', null, halted1);
    if (this.enabled() && marketOpen(this.now())) for (const x of this.lc.retryFailedExits()) this.log('EXIT_RETRY', x.entry, `${symbol(x.ticker)}: the first exit did not fill, trying again at ${x.price}`); // only while the market is open, so a try is not wasted overnight
    return r;
  }

  // Paper holdings against the practice account's own ledger, plus the recent log.
  status() {
    const s = Shadow.load(this.db), held = {};
    for (const u of this.db.prepare('select i.ticker, i.side, f.filled from intents i join lc_fill f on f.key=i.key').all()) held[symbol(u.ticker)] = (held[symbol(u.ticker)] || 0) + (u.side === 'BUY' ? 1 : -1) * (+u.filled || 0);
    const paper = Object.fromEntries(Object.values(s?.positions ?? {}).map(p => [p.sym, p.qty]));
    const rows = [...new Set([...Object.keys(paper), ...Object.keys(held)])].sort().filter(k => paper[k] || held[k]).map(k => ({ symbol: k, paper: paper[k] || 0, practice: held[k] || 0 }));
    return { allowed: true, enabled: this.enabled(), nextWindow: nextPlaceWindow(this.now()), maxOrderGbp: this.maxOrderGbp, maxNewPerDay: this.maxNewPerDay, halt: this.lc.ex.halted(), compare: rows,
      log: this.db.prepare('select at, kind, key, detail from auto_log order by id desc limit 40').all().map(l => ({ ...l, at: new Date(l.at).toISOString() })) };
  }
}
