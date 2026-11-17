// Trading 212 DEMO adapter + execution state machine. Not wired into the simulator yet; no live code path exists.
// Rules from the SDD: persist the intent before any outbound call, make exactly one POST attempt, treat every ambiguous
// outcome as UNKNOWN, reconcile broker first, never re-POST automatically, fail closed on anything unverified.
// API shape verified against https://docs.trading212.com/_bundle/api.yaml on 2026-10-30 (beta; POST orders are NOT idempotent).

export const DEMO_URL = 'https://demo.trading212.com/api/v0';
const MIN_GAP_MS = { LIMIT: 2000, STOP: 2000, ACTIVE: 5500, SUMMARY: 5500 }; // order placement: 1 per 2s; reading active orders or the account summary: 1 per 5s (with margin)

// ---------- adapter: one HTTP attempt, classified, never retried ----------
export class T212Demo {
  constructor({ key, secret, baseUrl = DEMO_URL, fetchImpl = globalThis.fetch, timeoutMs = 10000 }) {
    if (baseUrl !== DEMO_URL) throw new Error('Only the Trading 212 DEMO endpoint is allowed here.'); // boot-time allowlist
    if (!key || !secret) throw new Error('Demo key and secret are required.');
    this.auth = 'Basic ' + Buffer.from(`${key}:${secret}`).toString('base64'); // never logged, never stored
    this.f = fetchImpl; this.timeoutMs = timeoutMs;
  }
  async call(method, path, body) {
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), this.timeoutMs);
    let res;
    try {
      res = await this.f(DEMO_URL + path, { method, signal: ac.signal, headers: { authorization: this.auth, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    } catch (e) { return { kind: 'ambiguous', reason: e.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR' }; } finally { clearTimeout(t); }
    const s = res.status;
    if (s === 429) return { kind: 'limited', status: s, resetAt: Number(res.headers.get('x-ratelimit-reset')) || null };
    if (s === 408 || s >= 500) return { kind: 'ambiguous', reason: 'HTTP_' + s };
    if (s >= 400) return { kind: 'rejected', status: s, detail: await res.text().catch(() => '') };
    try { return { kind: 'ok', status: s, json: await res.json() }; } catch { return { kind: 'ambiguous', reason: 'BAD_RESPONSE_BODY' }; }
  }
  placeLimit = ({ ticker, quantity, limitPrice, timeValidity = 'DAY' }) => this.call('POST', '/equity/orders/limit', { ticker, quantity, limitPrice, timeValidity });
  placeStop = ({ ticker, quantity, stopPrice, timeValidity = 'GOOD_TILL_CANCEL' }) => this.call('POST', '/equity/orders/stop', { ticker, quantity, stopPrice, timeValidity });
  cancel = id => this.call('DELETE', `/equity/orders/${Number(id)}`);
  activeOrders = () => this.call('GET', '/equity/orders');
  history = cursor => this.call('GET', `/equity/history/orders?limit=50${cursor ? '&cursor=' + Number(cursor) : ''}`);
  positions = () => this.call('GET', '/equity/positions');
  summary = () => this.call('GET', '/equity/account/summary');
  instruments = () => this.call('GET', '/equity/metadata/instruments'); // all tradable instruments; 1 request per 50 seconds, needs the metadata permission
}

// ---------- executor: durable intents and the UNKNOWN protocol ----------
export class Executor {
  // capabilities: Set of "TYPE:TICKER" proven in demo (FR-031). Empty set means nothing may be sent.
  constructor({ db, adapter, capabilities = new Set(), now = () => Date.now(), sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
    this.db = db; this.a = adapter; this.cap = capabilities; this.now = now; this.sleep = sleep; this.next = {};
    db.exec(`create table if not exists intents(key text primary key, decision text, ticker text not null, side text not null, type text not null, qty text not null, price text not null,
      state text not null, note text, broker_id integer, created integer, submitted integer, attempts integer default 0);
      create table if not exists broker_audit(seq integer primary key autoincrement, at integer, key text, event text, detail text);
      create table if not exists broker_flags(name text primary key, value text);
      create table if not exists broker_acks(broker_id integer primary key);`);
  }
  audit(key, event, detail = '') { this.db.prepare('insert into broker_audit(at,key,event,detail) values(?,?,?,?)').run(this.now(), key, event, String(detail).slice(0, 300)); }
  get = key => this.db.prepare('select * from intents where key=?').get(key);
  halted = () => this.db.prepare("select value from broker_flags where name='halt'").get()?.value || null;
  // The reason, and what the app saw (which share, how many each side thought), so a halt can be understood afterwards and not just reported.
  halt(reason, detail = '') {
    const put = this.db.prepare('insert into broker_flags values(?,?) on conflict(name) do update set value=excluded.value');
    put.run('halt', reason); if (detail) put.run('halt_detail', String(detail).slice(0, 300)); else this.db.prepare("delete from broker_flags where name='halt_detail'").run();
    this.audit(null, 'HALT', detail ? `${reason}: ${detail}` : reason); this.onHalt?.(reason, detail);
  }
  haltDetail = () => this.db.prepare("select value from broker_flags where name='halt_detail'").get()?.value || null;
  unknown = () => this.db.prepare("select * from intents where state='UNKNOWN'").all();

  // Crash safety: a row still SUBMITTING after a restart may or may not have reached the broker.
  recover() { const n = this.db.prepare("update intents set state='UNKNOWN', note='RESTART_BEFORE_ACK' where state='SUBMITTING'").run().changes; if (n) this.audit(null, 'RECOVER', `${n} intents set UNKNOWN`); return n; }

  async submit({ key, decision = null, ticker, side, type, quantity, price, protective = false }) {
    const blocked = reason => { this.audit(key, 'BLOCKED', reason); return { state: 'BLOCKED', reason }; };
    const prior = this.get(key);
    if (prior) return prior; // duplicate delivery or UI retry: never a second POST
    if (this.halted() && !protective) return blocked('HALTED'); // protective stops must still go out while halted
    if (!this.cap.has(`${type}:${ticker}`)) return blocked('NOT_CERTIFIED');
    if (this.db.prepare("select 1 from intents where state in ('UNKNOWN','SUBMITTING') and ticker=?").get(ticker)) return blocked('UNKNOWN_ORDER');
    if (!['BUY', 'SELL'].includes(side) || !['LIMIT', 'STOP'].includes(type) || !(quantity > 0) || !(price > 0) || !Number.isFinite(quantity + price)) return blocked('INVALID_INTENT');
    this.db.prepare("insert into intents(key,decision,ticker,side,type,qty,price,state,created,attempts) values(?,?,?,?,?,?,?,'SUBMITTING',?,0)")
      .run(key, decision, ticker, side, type, String(quantity), String(price), this.now()); // durable BEFORE the call
    this.audit(key, 'INTENT', `${side} ${type} ${quantity} ${ticker} @ ${price}`);
    await this.pace(type);
    this.db.prepare('update intents set attempts=1, submitted=? where key=?').run(this.now(), key); // the single attempt
    const q = side === 'SELL' ? -quantity : quantity;
    const r = await (type === 'LIMIT' ? this.a.placeLimit({ ticker, quantity: q, limitPrice: price }) : this.a.placeStop({ ticker, quantity: q, stopPrice: price }));
    const set = (state, note, id = null) => { this.db.prepare('update intents set state=?, note=?, broker_id=? where key=?').run(state, note, id, key); this.audit(key, state, note); };
    if (r.kind === 'ok' && Number.isInteger(r.json?.id)) set('ACCEPTED', r.json.status || 'ACCEPTED', r.json.id);
    else if (r.kind === 'rejected') set('REJECTED', 'HTTP_' + r.status);
    else if (r.kind === 'limited') { set('REJECTED', 'RATE_LIMITED'); this.next[type] = this.now() + 5000; } // no retry; wait before the next order
    else set('UNKNOWN', r.reason || 'UNEXPECTED_RESPONSE'); // ambiguous: reconcile first
    return this.get(key);
  }
  async pace(type) { // reserve the next free slot synchronously so concurrent callers queue instead of bursting
    const at = Math.max(this.now(), this.next[type] ?? 0);
    this.next[type] = at + MIN_GAP_MS[type];
    if (at > this.now()) await this.sleep(at - this.now());
  }

  // Read-only: match UNKNOWN intents against broker state and detect orders we never sent.
  async reconcile() {
    await this.pace('ACTIVE');
    const [act, his] = [await this.a.activeOrders(), await this.pages()];
    if (act.kind !== 'ok' || !Array.isArray(act.json) || his == null) {
      this.audit(null, 'RECONCILE_FAILED', `active ${act.kind} ${act.status ?? act.reason ?? (Array.isArray(act.json) ? '' : 'not a list')}; history ${his == null ? 'unreadable' : 'ok'}`);
      this.halt('RECONCILE_UNAVAILABLE'); return { ok: false };
    }
    const broker = this.view = [...act.json, ...his.map(h => h.order)]; // Lifecycle reads fill status from this
    this.fills = new Map(); // order id -> shares, value and latest time of its fills, so the real fill price can be compared with the data feed
    for (const h of his) if (h.fill && h.order?.id != null) {
      const f = this.fills.get(h.order.id) ?? { qty: 0, value: 0, at: null }, q = +h.fill.quantity || 0;
      f.qty += q; f.value += q * (+h.fill.price || 0); if (h.fill.filledAt && (!f.at || h.fill.filledAt > f.at)) f.at = h.fill.filledAt; this.fills.set(h.order.id, f);
    }
    const known = new Set([...this.db.prepare('select broker_id from intents where broker_id is not null').all(), ...this.db.prepare('select broker_id from broker_acks').all()].map(r => r.broker_id));
    const out = { resolved: [], unresolved: [], unexpected: [] };
    for (const u of this.unknown()) {
      const hits = broker.filter(o => (o.ticker || o.instrument?.ticker) === u.ticker && o.side === u.side && Math.abs(o.quantity) === +u.qty
        && +(o.type === 'STOP' ? o.stopPrice : o.limitPrice) === +u.price && o.type === u.type && Date.parse(o.createdAt) >= u.created - 60000 && !known.has(o.id));
      if (hits.length === 1) { this.db.prepare("update intents set state='ACCEPTED', note='RECONCILED', broker_id=? where key=?").run(hits[0].id, u.key); known.add(hits[0].id); this.audit(u.key, 'RECONCILED', hits[0].id); out.resolved.push(u.key); }
      else { const note = hits.length ? 'AMBIGUOUS_MATCH' : 'NOT_FOUND_OWNER_MUST_CONFIRM'; this.db.prepare('update intents set note=? where key=?').run(note, u.key); out.unresolved.push({ key: u.key, note }); }
    }
    for (const o of act.json) if (!known.has(o.id)) out.unexpected.push(o.id); // a manual or foreign order is open at the broker
    if (out.unexpected.length) this.halt('UNEXPECTED_BROKER_ORDER');
    if (out.unresolved.some(x => x.note === 'AMBIGUOUS_MATCH')) this.halt('AMBIGUOUS_ORDER_MATCH');
    return { ok: true, ...out };
  }
  async pages() { // newest first; one page is enough to cover the recent window used for matching
    const r = await this.a.history();
    return r.kind === 'ok' && Array.isArray(r.json?.items) ? r.json.items : null;
  }
  // Owner decision after reconcile found nothing: the only way to clear UNKNOWN without a broker match. Needs MFA in production.
  ownerResolve(key, outcome, who = 'owner') {
    const u = this.get(key);
    if (!u || u.state !== 'UNKNOWN' || !['not_placed', 'placed'].includes(outcome)) return false;
    this.db.prepare('update intents set state=?, note=? where key=?').run(outcome === 'placed' ? 'ACCEPTED' : 'REJECTED', 'OWNER_' + outcome.toUpperCase(), key);
    this.audit(key, 'OWNER_RESOLVE', `${who}:${outcome}`); return true;
  }
  // Owner confirms a broker order we did not send (for example a manual trade) so it stops halting trading.
  acknowledgeBrokerOrder(id) { this.db.prepare('insert or ignore into broker_acks values(?)').run(Number(id)); this.audit(null, 'ACK_BROKER_ORDER', id); }
  // Resume only when nothing is unresolved and the broker agrees with us.
  async clearHalt() {
    if (this.unknown().length) return false;
    const r = await this.reconcile();
    if (!r.ok || r.unexpected.length) return false;
    this.db.prepare("delete from broker_flags where name in ('halt', 'halt_detail')").run(); this.audit(null, 'HALT_CLEARED'); return true;
  }
}
