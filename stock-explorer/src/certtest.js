// A practice fill test the server runs itself, once per share, when the owner arms it (one fresh code can arm up to twenty shares, run one after another in the same session): buy one share on the Trading 212 PRACTICE account, check a protective stop
// exists for exactly that share, sell it, and check the account is flat. It is the same test as scripts/demo-fill.js, with the numbers taken from a current
// price. Practice money only. It never certifies anything: a pass is a record, and certifying a share stays a deliberate step.
//
// Safety: it needs a fresh authenticator code to arm, covers one named share and one share, waits for the US market and a fresh price, refuses if anything is
// halted, unknown or already held, and removes its temporary permission for the share when it ends. It advances one small step per call (the server calls it
// every minute through the same queue as every other broker pass) and keeps its place in the database, so a restart loses nothing.
import { plan } from './fillplan.js';

const MIN = 60e3;
export const CERT = { qty: 1, maxNotionalUsd: 1500, expireMs: 3 * 864e5, fillWaitMs: 10 * MIN, exitWaitMs: 15 * MIN, quoteMaxAgeS: 1800 };
export const MAX_QUEUE = 20, MAX_FAILS = 2; // a share that fails its test twice is left alone until the owner looks at it
export const ACTIVE = ['ARMED', 'ENTRY', 'EXIT'];
// New York time decides the US session whatever the clocks in each country are doing. The test only starts from 10:15 to 15:15 there: at least 45 minutes after the open,
// because the price comes from a feed that can be 15 to 20 minutes behind and a quote from before the open says nothing about where the market is now (the first server
// run, at 9:34 New York time, bought on a pre-open price and the limit never filled), and early enough that a started test can also finish.
const newYork = now => {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(new Date(now)), g = t => p.find(x => x.type === t).value;
  return { day: g('weekday'), min: +g('hour') * 60 + +g('minute') };
};
export const usSettled = now => { const { day, min } = newYork(now); return day !== 'Sat' && day !== 'Sun' && min >= 10 * 60 + 15 && min <= 15 * 60 + 15; };
const windowOk = usSettled;

export class CertTest {
  constructor({ db, lc, quote, now = Date.now, allowed = ['AAPL_US_EQ'], eligible, isOpen = windowOk, permanent = new Set() }) {
    Object.assign(this, { db, lc, quote, now, allowed, isOpen, permanent });
    const base = eligible ?? (() => this.allowed); // the shares that may be queued: the server passes the ones that passed the instrument check and are not certified yet
    db.exec('create table if not exists cert_passed(ticker text primary key, at integer not null); create table if not exists cert_fails(ticker text primary key, n integer not null); create table if not exists cert_auto(id integer primary key check(id = 1), on_ integer not null)');
    this.eligible = () => base().filter(t => (db.prepare('select n from cert_fails where ticker=?').get(t)?.n ?? 0) < MAX_FAILS);
    for (const { ticker } of db.prepare('select ticker from cert_passed').all()) this.remember(ticker); // a share that passed its practice test stays certified for practice trading after every restart
    db.exec('create table if not exists cert_queue(ticker text primary key, pos integer not null, status text not null, note text, at integer)');
    db.exec(`create table if not exists cert_test(id integer primary key check(id = 1), state text not null, ticker text not null, armed_at integer not null, started_at integer, key text,
      price real, limit_px real, stop_px real, exit_px real, note text, finished_at integer, log text not null default '[]')`);
  }
  remember(ticker) { for (const c of [`LIMIT:${ticker}`, `STOP:${ticker}`]) { this.lc.ex.cap.add(c); this.permanent.add(c); } }
  autoOn = () => (this.db.prepare('select on_ from cert_auto where id=1').get()?.on_ ?? 1) === 1; // on unless the owner paused it
  setAuto(on) { this.db.prepare('insert into cert_auto values(1, ?) on conflict(id) do update set on_=excluded.on_').run(on ? 1 : 0); }
  // Hands-off mode: during the US window, when no test is running, queue the next shares that are ready. Practice account only; the go live checklist still reads the owner's own list.
  autoArm() {
    if (!this.autoOn() || ACTIVE.includes(this.state()) || !this.isOpen(this.now()) || this.lc.ex.halted()) return { ok: false };
    const list = this.eligible().slice(0, MAX_QUEUE); return list.length ? this.arm(list) : { ok: false, reason: 'NOTHING_TO_TEST' };
  }
  row = () => this.db.prepare('select * from cert_test where id=1').get() ?? null;
  state = () => this.row()?.state ?? 'IDLE';
  save(patch) { const k = Object.keys(patch); this.db.prepare(`update cert_test set ${k.map(x => x + '=?').join(', ')} where id=1`).run(...k.map(x => patch[x])); }
  say(text) { const r = this.row(), log = JSON.parse(r?.log ?? '[]'); log.push({ at: new Date(this.now()).toISOString(), text: String(text).slice(0, 240) }); this.save({ log: JSON.stringify(log.slice(-40)) }); }

  status() {
    const r = this.row(), queue = this.db.prepare('select ticker, status, note, at from cert_queue order by pos').all();
    const passed = queue.length ? queue.filter(x => x.status === 'PASSED').map(x => x.ticker) : r?.state === 'PASSED' ? [r.ticker] : []; // an older single test, from before there was a queue
    return { available: true, auto: this.autoOn(), certified: this.db.prepare('select count(*) n from cert_passed').get().n, allowed: this.allowed, candidates: this.eligible(), state: r?.state ?? 'IDLE', ticker: r?.ticker ?? null, armedAt: r ? new Date(r.armed_at).toISOString() : null, price: r?.price ?? null, limit: r?.limit_px ?? null,
      stop: r?.stop_px ?? null, exit: r?.exit_px ?? null, note: r?.note ?? null, log: JSON.parse(r?.log ?? '[]'), queue: queue.map(x => ({ ...x, at: x.at ? new Date(x.at).toISOString() : null })),
      certifyLine: passed.length ? passed.flatMap(t => [`LIMIT:${t}`, `STOP:${t}`]).join(',') : null };
  }
  // tickers: one share or a list (at most twenty), each of which must be eligible. They run one after another; the first is armed now.
  arm(tickers = this.allowed[0]) {
    const list = [...new Set([].concat(tickers))].slice(0, MAX_QUEUE), ok = new Set(this.eligible());
    if (!list.length || list.some(t => !ok.has(t))) return { ok: false, reason: 'NOT_ALLOWED' };
    if (ACTIVE.includes(this.state())) return { ok: false, reason: 'ALREADY_' + this.state() };
    this.db.exec('delete from cert_queue'); const ins = this.db.prepare("insert into cert_queue(ticker, pos, status) values(?,?,'QUEUED')"); list.forEach((t, i) => ins.run(t, i));
    this.begin(list[0]); return { ok: true, tickers: list };
  }
  begin(ticker) {
    this.db.prepare('insert or replace into cert_test(id, state, ticker, armed_at) values(1, ?, ?, ?)').run('ARMED', ticker, this.now());
    this.db.prepare("update cert_queue set status='ARMED' where ticker=?").run(ticker);
    this.say(`Armed for ${ticker}. It runs at the next US session once a fresh price is available.`);
  }
  cancel() { // only before anything is ordered: once a share is held the test must finish, because it ends by selling it
    if (this.state() !== 'ARMED') return { ok: false, reason: 'NOT_ARMED' };
    this.setAuto(false); // otherwise it would be queued again a minute later
    this.save({ state: 'CANCELLED', finished_at: this.now(), note: 'Cancelled by the owner before anything was ordered.' });
    this.db.prepare("update cert_queue set status='CANCELLED', note='Cancelled by the owner.' where status in ('ARMED','QUEUED')").run(); return { ok: true };
  }
  grant(ticker) { for (const c of [`LIMIT:${ticker}`, `STOP:${ticker}`]) this.lc.ex.cap.add(c); } // only for the test's own orders
  end(state, note) {
    const r = this.row(); if (r) for (const c of [`LIMIT:${r.ticker}`, `STOP:${r.ticker}`]) if (!this.permanent.has(c)) this.lc.ex.cap.delete(c);
    if (r && state === 'PASSED') { this.db.prepare('insert or replace into cert_passed values(?,?)').run(r.ticker, this.now()); this.remember(r.ticker); this.db.prepare('delete from cert_fails where ticker=?').run(r.ticker); }
    if (r && state === 'FAILED') this.db.prepare('insert into cert_fails values(?,1) on conflict(ticker) do update set n=n+1').run(r.ticker);
    this.save({ state, note: String(note).slice(0, 300), finished_at: this.now() }); this.say(`${state}: ${note}`);
    this.db.prepare('update cert_queue set status=?, note=?, at=? where ticker=?').run(state, String(note).slice(0, 200), this.now(), r?.ticker ?? '');
    // The next share in the queue starts at once, unless this one left something to look at: a halt, or a test share still held.
    const next = this.db.prepare("select ticker from cert_queue where status='QUEUED' order by pos limit 1").get();
    let started = null;
    if (next) {
      const problem = this.lc.ex.halted() || this.lc.unprotectedOrHeld().some(h => h.entry.startsWith('cert-'));
      if (problem) this.db.prepare("update cert_queue set status='SKIPPED', note='Not run: the previous share left something to check first.' where status='QUEUED'").run();
      else { this.begin(next.ticker); started = next.ticker; }
    }
    return { state, finished: true, note, ticker: r?.ticker ?? null, next: started };
  }

  async step() {
    const r = this.row(); if (!r || !ACTIVE.includes(r.state)) return { state: r?.state ?? 'IDLE' };
    const now = this.now(), ex = this.lc.ex;
    if (r.state === 'ARMED') {
      if (now - r.armed_at > CERT.expireMs) return this.end('EXPIRED', 'It was not run within three days, so it was dropped.');
      if (!this.isOpen(now)) return { state: 'ARMED', waiting: 'MARKET_CLOSED' };
      if (ex.halted() || ex.unknown().length) return { state: 'ARMED', waiting: 'HALTED_OR_UNKNOWN_ORDER' };
      if (this.lc.unprotectedOrHeld().some(h => h.ticker === r.ticker)) return this.end('FAILED', `${r.ticker} is already held on the practice account, so the test would mix with it. Nothing was ordered.`);
      const q = await this.quote(r.ticker);
      if (!q.ok || !(q.ageSec <= CERT.quoteMaxAgeS)) return { state: 'ARMED', waiting: q.ok ? 'PRICE_NOT_FRESH' : q.issue };
      if (q.price * CERT.qty > CERT.maxNotionalUsd) return this.end('FAILED', `The price ${q.price} is above the test's limit of ${CERT.maxNotionalUsd} dollars. Nothing was ordered.`);
      const p = plan(q.price), key = 'cert-' + now;
      this.grant(r.ticker);
      const e = await this.lc.enter({ key, ticker: r.ticker, quantity: CERT.qty, price: p.limit, stopPrice: p.stop });
      if (e.state !== 'ACCEPTED') return this.end('FAILED', `The entry was not accepted (${e.reason ?? e.state}). Nothing is held.`);
      this.save({ state: 'ENTRY', key, price: q.price, limit_px: p.limit, stop_px: p.stop, exit_px: p.exit, started_at: now });
      this.say(`Price ${q.price}. Buy limit ${p.limit}, stop ${p.stop}, exit ${p.exit}. The buy order was accepted.`);
      return { state: 'ENTRY' };
    }
    this.grant(r.ticker); // after a restart the permission must be there again
    const s = await this.lc.sync(); if (!s.ok) return { state: r.state, waiting: 'BROKER_READ_FAILED' };
    const filled = +(this.db.prepare('select filled from lc_fill where key=?').get(r.key)?.filled ?? 0), held = this.lc.unprotectedOrHeld().find(h => h.entry === r.key);
    if (r.state === 'ENTRY') {
      if (filled >= CERT.qty && held && held.need === CERT.qty && Math.abs(held.covered - held.need) < 1e-9) {
        const px = this.db.prepare('select price from lc_fillpx where key=?').get(r.key)?.price;
        this.say(`Bought ${CERT.qty} at ${px ?? 'an unreported price'}. A stop for exactly ${held.covered} share is live at the broker.`);
        const x = this.lc.exit({ entry: r.key, price: r.exit_px });
        if (x.state !== 'REQUESTED') return this.end('FAILED', `The exit could not be requested (${x.reason ?? x.state}). The share is held with its stop; sell it in the practice app.`);
        this.save({ state: 'EXIT' }); this.say(`Exit requested at ${r.exit_px}.`); return { state: 'EXIT' };
      }
      if (filled > 0 && now - r.started_at > CERT.fillWaitMs) return this.end('FAILED', 'The buy filled but the stop was not confirmed in time. Check the practice account: the stop repair keeps trying.');
      if (filled === 0 && now - r.started_at > CERT.fillWaitMs) {
        const u = this.db.prepare('select broker_id from intents where key=?').get(r.key); if (u?.broker_id) await this.lc.a.cancel(u.broker_id);
        return this.end('FAILED', 'The buy did not fill in ten minutes, so it was cancelled. Nothing is held.');
      }
      return { state: 'ENTRY' };
    }
    const st = this.lc.exitState(r.key); // EXIT
    if (st === 'DONE' && !held && !ex.halted() && !this.lc.unprotected().length) return this.end('PASSED', `Bought ${CERT.qty}, a stop for exactly that share was live, then it was sold. The practice account is flat, nothing is halted and nothing is unprotected.`);
    if (st === 'FAILED') {
      const again = this.lc.retryFailedExits();
      if (again.length) { this.say(`The sell did not fill, so it is being retried lower at ${again[0].price}.`); return { state: 'EXIT' }; }
      return this.end('FAILED', 'The sell did not fill after two tries. The stop is back and the share is still held: sell it in the practice app.');
    }
    if (now - r.started_at > CERT.fillWaitMs + CERT.exitWaitMs) return this.end('FAILED', 'The exit took too long. Check the practice account: the stop protects the share.');
    return { state: 'EXIT' };
  }
}
