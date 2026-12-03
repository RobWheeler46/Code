// Fill tracking, protective stops and position checks on top of Executor. DEMO only (see broker.js).
// Rules: every entry carries a stop price saved before the order goes out; once any shares fill, a stop for exactly the
// filled, unsold quantity must exist. Anything else halts new entries. Stops are the one order allowed while halted.
const num = x => +x || 0, EPS = 1e-9;
export const GRACE_MS = 15 * 60e3; // a fill at the US open can show in the positions a minute before it shows on the order (seen 2 December, Chipotle): a difference our own live limit order explains gets this long to settle
export const EXIT_TRIES = 2, RETRY_DISCOUNT = 0.97; // a second try asks 3 percent lower; after that the owner is told
const CLOSED = ['CANCELLED', 'REJECTED', 'REPLACED'], EXIT_MS = 180000; // an exit slower than this is abandoned and the stop restored

export class Lifecycle {
  constructor(ex) {
    this.ex = ex; this.db = ex.db; this.a = ex.a;
    this.db.exec(`create table if not exists lc_fill(key text primary key, filled text not null);
      create table if not exists lc_protect(entry text primary key, stop text not null);
      create table if not exists lc_fillpx(key text primary key, price real not null, at text, qty real not null);
      create table if not exists lc_exit(entry text primary key, price text not null, state text not null, at integer not null);`); // state: REQUESTED, SELLING, DONE, FAILED
    try { this.db.exec('alter table lc_exit add column tries integer not null default 1'); } catch { /* already there */ }
    this.db.exec("update lc_fill set filled = cast(abs(cast(filled as real)) as text) where cast(filled as real) < 0"); // repairs rows written before sells were read as positive quantities
  }

  // Ask to close an entry's remaining shares with a marketable SELL LIMIT. sync() does the work: cancel the stop, wait until the
  // broker shows it gone, sell, record the sale against the entry. If the sell fails or expires, the stop is placed again.
  exit({ entry, price }) {
    const p = this.unprotectedOrHeld().find(c => c.entry === entry);
    if (!p || !(price > 0)) return { state: 'BLOCKED', reason: !p ? 'NOTHING_HELD' : 'BAD_PRICE' };
    const cur = this.db.prepare('select state from lc_exit where entry=?').get(entry)?.state;
    if (cur === 'REQUESTED' || cur === 'SELLING') return { state: cur };
    this.db.prepare("insert into lc_exit(entry, price, state, at) values(?,?,'REQUESTED',?) on conflict(entry) do update set price=excluded.price, state='REQUESTED', at=excluded.at, tries=lc_exit.tries+1").run(entry, String(price), this.ex.now());
    this.ex.audit(entry, 'EXIT_REQUESTED', price); return { state: 'REQUESTED' };
  }
  // Exits that were abandoned (the sell did not fill in time and the stop is back) while the shares are still held.
  failedExits() {
    const held = new Map(this.unprotectedOrHeld().map(h => [h.entry, h]));
    return this.db.prepare("select entry, price, tries from lc_exit where state='FAILED'").all().filter(x => held.has(x.entry)).map(x => ({ ...x, ticker: held.get(x.entry).ticker }));
  }
  // The first attempt did not fill, so try once more, lower. After EXIT_TRIES nothing is retried and the owner is told instead.
  retryFailedExits() {
    const out = [];
    for (const x of this.failedExits()) {
      if (x.tries >= EXIT_TRIES) continue;
      const price = Math.round(+x.price * RETRY_DISCOUNT * 100) / 100;
      if (this.exit({ entry: x.entry, price }).state === 'REQUESTED') { this.ex.audit(x.entry, 'EXIT_RETRY', price); out.push({ entry: x.entry, ticker: x.ticker, price }); }
    }
    return out;
  }
  exitState = entry => this.db.prepare('select state from lc_exit where entry=?').get(entry)?.state ?? null;

  // SELLING ends when no sell for the entry is live: DONE if nothing is left to sell, else FAILED (stop repair takes over again).
  settleExits() {
    for (const x of this.db.prepare("select * from lc_exit where state='SELLING'").all()) {
      const c = this.unprotectedOrHeld().find(h => h.entry === x.entry);
      if (c?.pending || this.sells(x.entry).some(s => s.type === 'LIMIT' && s.state === 'ACCEPTED')) continue;
      this.db.prepare('update lc_exit set state=? where entry=?').run(c && c.need > EPS ? 'FAILED' : 'DONE', x.entry);
      this.ex.audit(x.entry, 'EXIT_' + (c && c.need > EPS ? 'FAILED' : 'DONE'), '');
    }
  }
  sells = entry => this.db.prepare("select i.*, coalesce(f.filled,'0') as filled from intents i left join lc_fill f on f.key=i.key where i.decision=? and i.side='SELL'").all(entry);

  // Entry: stop price saved first, cash verified at the broker, then one BUY LIMIT through the Executor.
  async enter({ key, ticker, quantity, price, stopPrice }) {
    const no = reason => ({ state: 'BLOCKED', reason });
    if (!(stopPrice > 0 && stopPrice < price)) return no('BAD_STOP');
    if (this.ex.halted()) return no('HALTED');
    if (!this.ex.cap.has(`STOP:${ticker}`)) return no('NOT_CERTIFIED'); // never open a position whose protective stop could not be placed
    await this.ex.pace('SUMMARY'); // the account summary allows 1 request per 5 seconds
    const s = await this.a.summary(); // a 429 here fails closed
    if (s.kind !== 'ok' || !(s.json?.cash?.availableToTrade >= quantity * price)) return no('CASH_UNVERIFIED_OR_SHORT');
    this.db.prepare('insert or ignore into lc_protect values(?,?)').run(key, String(stopPrice));
    return this.ex.submit({ key, ticker, side: 'BUY', type: 'LIMIT', quantity, price });
  }

  // What the broker's latest order lists (already read into ex.view) say about each of our accepted orders: record the shares filled and close finished ones.
  recordFills() {
    const view = new Map(this.ex.view.map(o => [o.id, o]));
    const put = this.db.prepare('insert into lc_fill values(?,?) on conflict(key) do update set filled=excluded.filled');
    for (const u of this.db.prepare("select * from intents where state='ACCEPTED' and broker_id is not null").all()) {
      const o = view.get(u.broker_id);
      if (!o) { this.ex.halt('ORDER_NOT_VISIBLE'); continue; } // accepted but in neither list: do not guess
      put.run(u.key, String(Math.abs(o.filledQuantity ?? 0))); // a filled sell is reported as a negative quantity; the ledger keeps shares as positive numbers
      const end = o.status === 'FILLED' ? 'FILLED' : CLOSED.includes(o.status) ? 'CLOSED' : null;
      if (end) this.db.prepare('update intents set state=?, note=? where key=?').run(end, o.status, u.key);
      const fp = this.ex.fills?.get(u.broker_id); // what it really filled at, kept for the feed comparison
      if (fp?.qty > 0 && Math.abs(o.filledQuantity ?? 0) > 0) this.db.prepare('insert or replace into lc_fillpx values(?,?,?,?)').run(u.key, fp.value / fp.qty, fp.at, fp.qty);
    }
  }

  // One pass: reconcile, record fills, repair stops, check positions. Safe to call repeatedly.
  async sync() {
    const rec = await this.ex.reconcile();
    if (!rec.ok) return { ok: false };
    this.recordFills();
    this.settleExits();
    for (const x of this.db.prepare("select * from lc_exit where state in ('REQUESTED','SELLING') and ?-at>?").all(this.ex.now(), EXIT_MS)) {
      if (x.state === 'REQUESTED') this.db.prepare("update lc_exit set state='FAILED' where entry=?").run(x.entry); // never reached the sell: restore the stop
      else for (const s of this.sells(x.entry)) if (s.type === 'LIMIT' && s.state === 'ACCEPTED') await this.a.cancel(s.broker_id); // next pass sees it closed and replaces the stop
      this.ex.audit(x.entry, 'EXIT_TIMEOUT', x.state);
    }
    const replacing = new Set();
    for (const x of this.db.prepare("select * from lc_exit where state='REQUESTED'").all()) {
      const c = this.unprotectedOrHeld().find(h => h.entry === x.entry);
      if (!c) { this.db.prepare("update lc_exit set state='DONE' where entry=?").run(x.entry); continue; }
      if (c.pending) continue;
      for (const s of c.live) await this.a.cancel(s.broker_id); // reply is not trusted: the next read shows CANCELLED
      if (c.live.length) continue;
      this.db.prepare("update lc_exit set state='SELLING' where entry=?").run(x.entry);
      await this.ex.submit({ key: `exit:${x.entry}:${c.sells}`, decision: x.entry, ticker: c.ticker, side: 'SELL', type: 'LIMIT', quantity: c.need, price: +x.price, protective: true });
      this.settleExits(); // a refused sell goes straight back to FAILED so the stop is replaced in this same pass
    }
    for (const c of this.unprotected()) {
      if (c.pending) continue; // an UNKNOWN or in-flight stop blocks the ticker until reconcile resolves it
      let wait = false;
      for (const s of c.live) { await this.a.cancel(s.broker_id); wait = true; } // reply is not trusted: the next read shows CANCELLED
      if (wait) { replacing.add(c.entry); continue; }
      await this.ex.submit({ key: `stop:${c.entry}:${c.need}:${c.stops.length}`, decision: c.entry, ticker: c.ticker, side: 'SELL', type: 'STOP', quantity: c.need, price: +c.stop, protective: true });
    }
    if (this.unprotected().some(c => !replacing.has(c.entry))) this.ex.halt('UNPROTECTED_POSITION');
    const pos = await this.checkPositions();
    return { ok: true, positionsOk: pos.ok, unprotected: this.unprotected().length };
  }

  // Shares we filled and still hold, per entry, against the stops covering them.
  // Entries with shares still held (any sell, stop or exit, reduces what is held), and what covers them.
  unprotectedOrHeld() {
    return this.db.prepare('select p.entry, p.stop, i.ticker, f.filled from lc_protect p join intents i on i.key=p.entry join lc_fill f on f.key=p.entry').all()
      .map(p => {
        const sells = this.sells(p.entry), stops = sells.filter(s => s.type === 'STOP'), live = stops.filter(s => s.state === 'ACCEPTED');
        return { ...p, stops, live, sells: sells.length, need: num(p.filled) - sells.reduce((a, s) => a + num(s.filled), 0),
          covered: live.reduce((a, s) => a + num(s.qty) - num(s.filled), 0), pending: sells.some(s => ['UNKNOWN', 'SUBMITTING'].includes(s.state)) };
      }).filter(c => c.need > EPS);
  }
  // Held shares whose live stop does not match, except entries being deliberately exited (REQUESTED or SELLING).
  unprotected() {
    return this.unprotectedOrHeld().filter(c => Math.abs(c.covered - c.need) > EPS && !['REQUESTED', 'SELLING'].includes(this.exitState(c.entry)));
  }

  // Broker positions must equal our own filled buys minus filled sells. Any difference halts (a manual trade, a lost fill).
  async checkPositions(again = false) {
    const r = await this.a.positions();
    if (r.kind !== 'ok' || !Array.isArray(r.json)) { this.ex.halt('POSITIONS_UNAVAILABLE'); return { ok: false }; }
    const want = {}, got = {};
    for (const u of this.db.prepare('select i.ticker, i.side, f.filled from intents i join lc_fill f on f.key=i.key').all()) want[u.ticker] = (want[u.ticker] || 0) + (u.side === 'BUY' ? 1 : -1) * num(u.filled);
    for (const p of r.json) got[p.instrument?.ticker ?? p.ticker] = num(p.quantity);
    const diffs = [...new Set([...Object.keys(want), ...Object.keys(got)])].filter(t => Math.abs((want[t] || 0) - (got[t] || 0)) > EPS);
    if (diffs.length && !again) { // a fill can land between reading the orders and reading the positions (a sell placed just above the market fills within a second): look again with fresh order lists before calling it a mismatch
      const rec = await this.ex.reconcile();
      if (rec.ok) { this.recordFills(); this.settleExits(); return this.checkPositions(true); }
    }
    if (diffs.length) { // explained by our own live limit orders (a buy that has just filled, a sell that has just gone through)? Then wait a little; anything else halts at once
      const live = {};
      for (const u of this.db.prepare("select i.ticker, i.side, i.qty, coalesce(f.filled, '0') filled from intents i left join lc_fill f on f.key = i.key where i.type = 'LIMIT' and i.state in ('ACCEPTED', 'SUBMITTING', 'UNKNOWN')").all()) { const o = live[u.ticker] ??= { buy: 0, sell: 0 }; o[u.side === 'BUY' ? 'buy' : 'sell'] += Math.max(0, num(u.qty) - Math.abs(num(u.filled))); }
      const explained = t => { const d = (got[t] || 0) - (want[t] || 0); return d > 0 ? d <= (live[t]?.buy ?? 0) + EPS : -d <= (live[t]?.sell ?? 0) + EPS; };
      if (diffs.every(explained)) { this.graceSince ??= this.ex.now(); if (this.ex.now() - this.graceSince < GRACE_MS) return { ok: true, settling: diffs }; }
    }
    if (diffs.length) { this.graceSince = null; this.ex.halt('POSITION_MISMATCH', diffs.map(t => `${t}: the broker holds ${got[t] || 0}, our records say ${want[t] || 0}`).join('; ')); return { ok: false, diffs }; }
    this.graceSince = null; return { ok: true };
  }

  // Owner action. Resume only with every position covered, positions matching and the broker reconciled.
  async clearHalt() {
    if (this.unprotected().length || !(await this.checkPositions()).ok) return false;
    return this.ex.clearHalt();
  }
}
