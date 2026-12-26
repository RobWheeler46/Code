// Control plane for the SYNTHETIC_DEMO slice. Zero dependencies: node:http + node:sqlite. Local only (127.0.0.1).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import * as E from './engine.js';
import { T212Demo, Executor } from './broker.js';
import { Lifecycle, EXIT_TRIES } from './lifecycle.js';
import { authFromEnv } from './auth.js';
import * as Shadow from './shadow.js';
import { signalCheck } from './signalcheck.js';
import * as Council from './council.js';
import { forward } from './councilscore.js';
import { createScheduler } from './schedule.js';
import { backup, dailyBackup } from './backup.js';
import { Worker } from 'node:worker_threads';
import * as Long from './longrun.js';
import { CertTest, ACTIVE as CERT_ACTIVE } from './certtest.js';
import { fetchQuote } from './eodhd.js';
import { AutoTrader, due } from './autotrade.js';
import { digest } from './digest.js';
import { createAlerts, watch } from './alerts.js';
import * as Instruments from './instruments.js';
import { stopAll } from './killswitch.js';
import * as GoLive from './golive.js';
import * as FeedCheck from './feedcheck.js';
import * as ExecCheck from './execcheck.js';
import { explain, METRIC_IDS } from './metrics.js';
import { GLOSSARY, GLOSSARY_VERSION } from './glossary.js';
const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version, STARTED = new Date().toISOString(); // the version is bumped with each deploy, so the page header shows which one is running

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// DATA_DIR is the Railway volume mount (for example /app/data). SITE_PASSWORD gates everything except /health.
const dataDir = process.env.DATA_DIR || path.join(root, 'data'), HOST = process.env.HOST || '127.0.0.1', PASSWORD = process.env.SITE_PASSWORD || '';
fs.mkdirSync(dataDir, { recursive: true });
const db = new DatabaseSync(process.env.DB || path.join(dataDir, 'sim.db'));
// Sign-in (password + authenticator code) when AUTH_* are set; otherwise the older shared SITE_PASSWORD; otherwise local only.
const AUTH = authFromEnv(db), publicHost = HOST !== '127.0.0.1';
if (publicHost && !PASSWORD && !AUTH) { console.error('Refusing to listen on a public address without sign-in (AUTH_*) or SITE_PASSWORD.'); process.exit(1); }
if (publicHost && !AUTH && (process.env.T212_DEMO_KEY || process.env.T212_DEMO_SECRET)) { console.error('Refusing to hold broker keys on a public address without password and code sign-in (AUTH_*).'); process.exit(1); }
const sid = req => /(?:^|;\s*)sid=([\w-]+)/.exec(req.headers.cookie || '')?.[1];
const clientIp = req => String(req.headers['x-forwarded-for'] || '').split(',').at(-1).trim() || req.socket.remoteAddress || '?'; // last hop is the one our proxy added
const authed = req => {
  if (AUTH) return AUTH.session(sid(req));
  if (!PASSWORD) return true;
  const given = Buffer.from(Buffer.from((req.headers.authorization || '').slice(6), 'base64').toString().split(':').slice(1).join(':'));
  const want = Buffer.from(PASSWORD);
  return given.length === want.length && timingSafeEqual(given, want); // any username, password must match
};
db.exec('create table if not exists runs(id text primary key, created text, parent text, state text)');
const cache = new Map();

const load = id => {
  if (cache.has(id)) return cache.get(id);
  const r = db.prepare('select state from runs where id=?').get(id);
  if (!r) return null;
  const s = JSON.parse(r.state); s.data = E.genData(s.cfg.seed, s.cfg.scenario);
  cache.set(id, s); return s;
};
// One UPDATE per request = atomic checkpoint. ponytail: whole-state JSON snapshot; split into event tables when runs get long.
const save = s => { const { data, ...rest } = s; db.prepare('update runs set state=? where id=?').run(JSON.stringify(rest), s.id); };

class Problem extends Error { constructor(status, title, detail) { super(title); this.status = status; this.detail = detail; } }
const SCENARIOS = { gap_down: [.02, .4], fx_shock: [.02, .3], spread_mult: [2, 10] };

function validate(b) {
  if (b.mode && b.mode !== E.MODE) throw new Problem(422, 'Unsupported mode', `Only ${E.MODE} is built. LIVE can never be requested here.`);
  const capital = Number(b.capital ?? 3000), seed = Number(b.seed ?? 1);
  if (!Number.isInteger(capital) || capital < 500 || capital > 100000) throw new Problem(422, 'Invalid capital', 'Virtual balance must be a whole number of pounds from 500 to 100000.');
  if (!Number.isInteger(seed) || seed < 1 || seed > 999999) throw new Problem(422, 'Invalid seed', 'Seed must be a whole number from 1 to 999999.');
  let scenario = null;
  if (b.scenario?.type) {
    const r = SCENARIOS[b.scenario.type], size = Number(b.scenario.size), atDay = Number(b.scenario.atDay ?? 60);
    if (!r || !(size >= r[0] && size <= r[1])) throw new Problem(422, 'Invalid scenario', `Unknown type or size outside ${r ? r.join(' to ') : 'range'}.`);
    if (!Number.isInteger(atDay) || atDay < 5 || atDay > 240) throw new Problem(422, 'Invalid scenario day', 'Day must be a whole number from 5 to 240.');
    scenario = { type: b.scenario.type, size, atDay };
  }
  const minEdgePct = Number(b.minEdgePct ?? 0);
  if (!(minEdgePct >= -5 && minEdgePct <= 10)) throw new Problem(422, 'Invalid smallest gain', 'Smallest gain must be a number from -5 to 10 percent.');
  return { mode: E.MODE, capital, seed, scenario, minEdgePct };
}
function create(cfg, parent = null) {
  const s = E.createSim(cfg); s.id = crypto.randomUUID().slice(0, 8);
  db.prepare('insert into runs values(?,?,?,?)').run(s.id, new Date().toISOString(), parent, '{}');
  save(s); cache.set(s.id, s); return s;
}

const gbpC = p => p; // pence stay integers on the wire; the UI formats
function summary(s) {
  const d = s.cursor - 1, pos = E.holdings(s, d), nav = s.cash + pos, cap = s.cfg.capital * 100, last = s.nav.at(-1);
  return { id: s.id, mode: E.MODE, state: E.state(s), cfg: s.cfg, parent: s.parent ?? null, day: d - E.WARM + 1, days: E.TOTAL - E.WARM, date: E.dateOf(d), halted: s.halted, paused: s.paused, estop: s.estop,
    cash: s.cash, reserved: s.orders.filter(o => o.state === 'PENDING' && o.side === 'BUY').reduce((a, o) => a + o.reserve, 0), shares: pos, nav, pnl: nav - cap, pnlPct: (nav - cap) / cap * 100,
    bench: last.bench, benchPct: (last.bench - cap) / cap * 100, exposurePct: pos / nav * 100, dd: 1 - nav / s.hwm, hwm: s.hwm, costs: s.costs,
    runHash: E.short({ cfg: s.cfg, j: s.journal.map(j => j.inputHash) }) };
}
function view(s) {
  const d = s.cursor - 1, D = s.data, base = summary(s);
  const positions = Object.values(s.positions).map(p => {
    const x = D.insts[p.i], v = E.holdings({ ...s, positions: { [p.sym]: p } }, d);
    return { symbol: p.sym, name: x.name, market: x.mkt, sector: x.sector, ccy: x.ccy, qty: p.qty, entry: p.entry, last: x.bars[d].c, value: v, cost: p.cost, pnl: v - p.cost, stop: p.stop,
      protection: s.orders.find(o => o.id === p.stopOrder)?.state === 'RESTING' ? 'PROTECTED' : 'UNPROTECTED', held: d - p.fillDay, plannedRisk: p.plannedRisk, asOf: E.dateOf(d) };
  });
  const exp = { UK: 0, US: 0, sec: {} };
  positions.forEach(p => { exp[p.market] += p.value; exp.sec[p.sector] = (exp.sec[p.sector] || 0) + p.value; });
  const slim = r => ({ symbol: r.symbol, name: r.name, market: r.market, sector: r.sector, price: r.price, ccy: r.ccy, eligible: r.eligible, why: r.why, score: r.score, pred: r.pred, models: r.models, pct: r.pct, held: !!s.positions[r.symbol] });
  return { ...base, model: s.model && { ...s.model, w: undefined, day: s.model.trainedDay != null ? s.model.trainedDay - E.WARM + 1 : null }, positions, exposure: { UK: exp.UK, US: exp.US, sectors: exp.sec }, policy: { ...E.POLICY, hash: E.POLICY_HASH },
    ranking: s.latest && { date: s.latest.date, regime: s.latest.regime, weights: s.latest.weights, rows: s.latest.rows.map(slim) },
    navSeries: s.nav.map(n => [n.date, n.nav, n.bench]), /* the series must not be named nav: that overwrote the single total value */ orders: s.orders.slice(-60).reverse(), fills: s.fills.slice(-60).reverse(), closed: s.closed.slice().reverse(),
    journal: s.journal.slice(-400).reverse(), ledger: s.ledger.slice(-60).reverse(), checks: E.checks(s),
    incidents: s.journal.filter(j => j.type === 'INCIDENT' || j.type === 'CONTROL').slice(-30).reverse() };
}

// Trading 212 DEMO broker panel. Exists only when both demo credentials are set; there is no route that places a new buy.
let LC = null;
if (process.env.T212_DEMO_KEY && process.env.T212_DEMO_SECRET) {
  const ex = new Executor({ db, adapter: new T212Demo({ key: process.env.T212_DEMO_KEY, secret: process.env.T212_DEMO_SECRET }), capabilities: new Set((process.env.T212_CERTIFIED || '').split(',').filter(Boolean)) });
  ex.recover(); LC = new Lifecycle(ex);
}
if (LC) LC.ex.onHalt = (reason, detail) => console.log('[halt]', reason, detail || '');
const priceAge = () => { try { const d = db.prepare('select max(date) d from shadow_bars').get().d, n = d ? Math.floor((Date.now() - Date.parse(d)) / 864e5) : 0; return n > 4 ? { date: d, days: n } : null; } catch { return null; } }; // the same four day limit the automatic buyer uses
const brokerView = () => !LC ? { configured: false } : { configured: true, halt: LC.ex.halted(), haltDetail: LC.ex.haltDetail(), stale: priceAge(),
  unknown: LC.ex.unknown().map(u => ({ key: u.key, ticker: u.ticker, side: u.side, qty: u.qty, note: u.note })),
  unprotected: LC.unprotected().map(c => ({ ticker: c.ticker, held: c.need, covered: c.covered, stop: c.stop })),
  holdings: LC.unprotectedOrHeld().map(h => ({ symbol: Instruments.symbolFor(h.ticker), qty: h.need, paid: db.prepare('select price from lc_fillpx where key=?').get(h.entry)?.price ?? null, stop: Number(h.stop) || null, covered: Math.abs(h.covered - h.need) < 1e-6, exiting: !!LC.exitState(h.entry) })),
  failedExits: LC.failedExits().map(x => ({ ticker: x.ticker, tries: x.tries })),
  certified: [...LC.ex.cap].filter(c => c.startsWith('STOP:')).map(c => Instruments.symbolFor(c.slice(5))), // shares cleared to trade at the practice account
  recent: db.prepare('select key,ticker,side,type,qty,price,state,note from intents order by created desc limit 20').all() };
Shadow.init(db);
let updating = null, checked = null, councilCache = null; // one real-data update at a time; the last signal check
const runShadow = () => (updating ??= Shadow.update(db).then(r => { if (r.ok) setImmediate(() => { // after the reply has gone out: sealing scores a few hundred shares, which can take a while on the first run after a restart
    warmResearch(); try { const b = dailyBackup(db, path.join(dataDir, 'backups')); console.log('[backup]', path.basename(b.file), b.bytes, 'bytes'); } catch (e) { console.log('[backup failed]', e.message); } }); return r; }).finally(() => { updating = null; })); // new sessions seal that day's opinions, never blocking the update
// Research only long history check: fetch about fifteen years of the same shares, then analyse on a worker thread. Nothing else reads the result.
let longJob = { state: 'idle' };
// The long history runs by itself about once a month, in the quiet hours (03:00 to 05:59 UTC), once there are real prices. The button under Advanced still works.
setTimeout(() => setImmediate(warmResearch), 90e3).unref();
setInterval(() => {
  const h = new Date().getUTCHours(), r = Long.load(db);
  if (process.env.EODHD_API_KEY && h >= 3 && h <= 5 && longJob.state !== 'fetching' && longJob.state !== 'analysing' && Shadow.buildData(db) && (!r?.picks || Date.now() - Date.parse(r.at) > 30 * 864e5)) { console.log('[long history] monthly run'); startLong(); }
}, 36e5).unref();
const longStatus = () => ({ ...longJob, result: Long.load(db), keySet: !!process.env.EODHD_API_KEY });
function startLong() {
  if (longJob.state === 'fetching' || longJob.state === 'analysing') return;
  longJob = { state: 'fetching', done: 0, total: 0, startedAt: new Date().toISOString() }; console.log('[long history] started');
  (async () => {
    const f = await Long.fetchLong(db, { progress: (done, total) => { longJob.done = done; longJob.total = total; } });
    if (!f.ok) throw new Error(f.issues.join('; '));
    longJob.failed = f.failed; longJob.state = 'analysing'; console.log('[long history] fetched', f.fetched, 'failed', f.failed.length, f.failed.slice(0, 5).join('; '));
    const res = await new Promise((ok, no) => { const w = new Worker(new URL('./longworker.js', import.meta.url), { workerData: { dbPath: process.env.DB || path.join(dataDir, 'sim.db') } }); w.once('message', ok); w.once('error', no); });
    if (!res.ok || !res.result?.ok) throw new Error(res.error ?? res.result?.reason ?? 'The check did not finish.');
    Long.save(db, res.result); longJob = { ...longJob, state: 'done', finishedAt: new Date().toISOString() }; console.log('[long history] done', res.result.shares, 'shares', res.result.sessions, 'sessions, verdict', res.result.verdict);
  })().catch(e => { longJob = { ...longJob, state: 'error', error: String(e.message).slice(0, 400) }; console.log('[long history] stopped:', longJob.error); });
}
// The research pages load by themselves, so their results are worked out ahead of time: after each fetch, and once shortly after a start. Never fatal.
function warmResearch() {
  try { sealCouncil(); } catch (e) { console.log('[council seal failed]', e.message); }
  try { const D = Shadow.buildData(db); if (D && checked?.total !== D.total) checked = { total: D.total, result: signalCheck(D) }; } catch (e) { console.log('[signal check failed]', e.message); }
}
function sealCouncil() { // cached per stored session count; the first record for a date and share is never rewritten
  const D = Shadow.buildData(db); if (!D) return null;
  const events = Shadow.eventDates(db), issues = Shadow.eventIssues(db), accounts = Shadow.accountsWhy(db, D), key = D.total + '|' + events.size + '|' + issues.size + '|' + [...accounts.values()].join(';') + '|' + [...events.values()].reduce((a, v) => a + v.length, 0); // new sessions or new earnings dates
  if (councilCache?.key !== key) { const result = Council.council(D, undefined, undefined, events, issues, accounts); Council.seal(db, result); councilCache = { key, result }; }
  return councilCache.result;
}
// SHADOW_AUTO=07:00 fetches real prices every day at that time (UTC), catching up after a restart; unset means button only.
let SCHED = null;
if (process.env.SHADOW_AUTO) {
  SCHED = createScheduler({ db, at: process.env.SHADOW_AUTO, run: async () => { const r = await runShadow(); console.log('[daily fetch]', r.ok ? `ok, ${r.steps} new session(s), as of ${r.asOf}${r.replaced?.length ? '; ' + r.replaced.join('; ') : ''}` : 'REFUSED ' + r.issues.join('; ')); return r; } });
  const go = () => SCHED.tick().catch(e => console.error('[daily fetch] scheduler error', e));
  setInterval(go, 60000).unref(); setTimeout(go, 10000).unref();
}
const autoStatus = () => SCHED?.status() ?? { enabled: false };
const shadowReply = extra => ({ ...extra, view: { ...Shadow.view(db), auto: autoStatus() } });
let queue = Promise.resolve(); // broker passes run strictly one after another, whether from a button or the schedule
const once = fn => { const p = queue.catch(() => {}).then(fn); queue = p; return p; };

// Automatic PRACTICE orders. Two locks: the broker must be connected and the server must say AUTOTRADE_ALLOWED=yes. Even then it starts OFF
// and needs the owner (fresh code when sign-in is on) to switch it on. The protection pass below runs regardless, because stops must be kept.
const AUTO = LC && process.env.AUTOTRADE_ALLOWED === 'yes' ? new AutoTrader({ db, lc: LC, maxOrderGbp: Number(process.env.AUTOTRADE_MAX_ORDER_GBP) || 250, maxNewPerDay: Number(process.env.AUTOTRADE_MAX_NEW_PER_DAY) || 3 }) : null;
// The practice fill test the server runs itself, once, when the owner arms it (fresh code). Practice account only; see src/certtest.js.
// Large, liquid, low priced US shares, offered for the test first. Only ones that passed the instrument check and are not certified yet are eligible.
const CERT_PRIORITY = ['KO', 'PEP', 'CSCO', 'INTC', 'PFE', 'VZ', 'T', 'BAC', 'WFC', 'C', 'F', 'MO', 'KMI', 'CMCSA', 'GM', 'SLB', 'XOM', 'CVX', 'MRK', 'JNJ', 'PG', 'WMT', 'DIS', 'MSFT', 'JPM'];
const CERT_DONE = new Set((process.env.T212_CERTIFIED || '').split(',').filter(Boolean));
const certEligible = () => {
  const checks = Instruments.load(db), active = new Set(Shadow.activeUniverse(db).map(u => u[0]));
  const order = [...CERT_PRIORITY, ...[...active].filter(s => !CERT_PRIORITY.includes(s))]; // after the favourites, every other share that passed the check; one above the price limit just fails the test before ordering anything
  return order.filter(s => active.has(s) && checks.get(s)?.ok && !(CERT_DONE.has(`LIMIT:${Instruments.tickerFor(s)}`) && CERT_DONE.has(`STOP:${Instruments.tickerFor(s)}`))).map(Instruments.tickerFor);
};
const CERT = AUTO ? new CertTest({ db, lc: LC, quote: t => fetchQuote(Instruments.symbolFor(t)), eligible: certEligible, allowed: certEligible(), permanent: CERT_DONE }) : null;
if (AUTO) {
  const last = {}, warn = what => e => console.error('[auto]', what, e);
  setInterval(() => {
    const t = Date.now(), j = due(t, last);
    if (j.place && AUTO.enabled()) { last.place = t; once(() => AUTO.placeNew()).then(r => r.placed && console.log('[auto] placed', r.placed), warn('place')); }
    if (j.sync) { last.sync = t; once(() => AUTO.cycle()).catch(warn('cycle')); }
    if (LC && t - (last.ins ?? 0) > 6 * 36e5) { last.ins = t; once(() => Instruments.verify({ db, adapter: LC.a, universe: Shadow.activeUniverse(db).filter(u => !Shadow.isUK(u[0])) })).catch(warn('instruments')); } // keeps the share check fresh, so new shares become testable without a click
    if (CERT && !CERT_ACTIVE.includes(CERT.state()) && process.env.EODHD_API_KEY) { const a = CERT.autoArm(); if (a.ok) console.log('[certtest] automatically queued', a.tickers.join(', ')); }
    if (CERT && CERT_ACTIVE.includes(CERT.state())) once(() => CERT.step()).then(r => { if (r.finished) { console.log('[certtest]', r.ticker, r.state, r.note); // a failure alerts at once; passes are summed up once per batch, so a full day of tests is a handful of alerts and not sixty
      if (r.state !== 'PASSED') ALERTS?.send({ key: 'certtest:' + Date.now(), title: `Practice fill test ${r.ticker ?? ''} ${r.state.toLowerCase()}`, message: r.note + (r.next ? ` Next: ${r.next}.` : ''), priority: 5, tags: 'warning' });
      if (!r.next) { const q = CERT.status().queue, n = st => q.filter(x => x.status === st).length; ALERTS?.send({ key: 'certtest-batch:' + Date.now(), title: 'Practice fill tests finished', message: `${n('PASSED')} passed and certified, ${n('FAILED')} failed, ${n('SKIPPED') + n('CANCELLED')} not run. ${CERT.status().certified} shares certified automatically in all.`, priority: n('FAILED') ? 4 : 3, tags: 'white_check_mark' }); } } }, warn('certtest'));
  }, 60000).unref();
  console.log('[auto] automatic practice orders are permitted here; they are', AUTO.enabled() ? 'ON' : 'OFF');
}
// Phone alerts: ALERT_NTFY_TOPIC (a long random topic you subscribe to in the ntfy phone app). Unset means off. A bad topic stops the server so it is never silently unprotected.
const ALERTS = process.env.ALERT_NTFY_TOPIC ? createAlerts({ db, topic: process.env.ALERT_NTFY_TOPIC, server: process.env.ALERT_NTFY_SERVER || undefined }) : null;
if (ALERTS) {
  const look = async () => {
    let autoLog = [], top = 0;
    if (AUTO) { // only activity since the last look; the first look starts from now, so old history is never replayed as alerts
      top = db.prepare('select coalesce(max(id), 0) m from auto_log').get().m;
      const from = ALERTS.state('autoLogId'); if (from == null) ALERTS.state('autoLogId', top);
      else autoLog = db.prepare('select id, kind, key, detail from auto_log where id > ? order by id limit 20').all(Number(from));
    }
    const l = SCHED?.status().last, res = await watch(ALERTS, { halt: LC?.ex.halted() ?? null, unknown: LC?.ex.unknown() ?? [], unprotected: LC?.unprotected() ?? [], failedExits: (LC?.failedExits() ?? []).filter(x => x.tries >= EXIT_TRIES),
      fetchFailed: l && !l.ok && l.tries >= 4 ? { day: l.day, detail: l.detail } : null, // quiet while the early retries run; the fourth, about 11:00, is still ahead of the buying window
      stale: AUTO ? priceAge() : null, replaced: l?.ok && /history replaced/.test(l.detail ?? '') ? { day: l.day, detail: l.detail } : null, autoLog });
    const lost = res.some(r => r.key.startsWith('auto-log:') && !r.sent && r.reason !== 'COOLDOWN'); // a failed send is retried next minute
    if (autoLog.length && !lost) ALERTS.state('autoLogId', autoLog.at(-1).id);
    await digest(ALERTS, digestSnap);
  };
  const digestSnap = () => { // read only when a summary is due
    const s = Shadow.load(db), since = new Date(Date.now() - 7 * 864e5).getTime();
      return { nav: s?.nav ?? [], halt: LC?.ex.halted() ?? null, stale: priceAge(), auto: !!AUTO?.enabled(),
        holdings: (LC?.unprotectedOrHeld() ?? []).map(h => ({ symbol: Instruments.symbolFor(h.ticker), qty: h.need, covered: Math.abs(h.covered - h.need) < 1e-6 })),
        log: AUTO ? db.prepare("select at, kind, detail from auto_log where at > ? and kind in ('BUY','FILLED','EXIT') order by id").all(since) : [] };
  };
  const go = () => look().catch(e => console.error('[alerts]', e));
  setInterval(go, 60000).unref(); setTimeout(go, 20000).unref();
  console.log('[alerts] phone alerts are on');
}
// Outside monitor: HEARTBEAT_URL is a ping address from a service such as healthchecks.io. The app calls it every five minutes and
// that service alerts the owner when the calls stop, which is the one thing a switched off app cannot do for itself.
if (/^https:\/\//.test(process.env.HEARTBEAT_URL ?? '')) {
  const beat = () => fetch(process.env.HEARTBEAT_URL, { signal: AbortSignal.timeout(8000) }).catch(() => console.log('[heartbeat] ping failed'));
  setInterval(beat, 5 * 60000).unref(); beat(); console.log('[heartbeat] outside monitor pings are on');
}
const autoView = () => AUTO ? AUTO.status() : { allowed: false, reason: LC ? 'AUTOTRADE_ALLOWED is not set to yes on the server' : 'no practice broker is connected' };

const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)); };
const body = req => new Promise((ok, no) => { let b = ''; req.on('data', c => { b += c; if (b.length > 1e4) { no(new Problem(413, 'Body too large')); req.destroy(); } }); req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch { no(new Problem(400, 'Invalid JSON')); } }); });
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

async function route(req, res, url) {
  const p = url.pathname, m = req.method;
  if (p === '/health') return send(res, 200, { ok: true });
  const cookie = (v, age) => `sid=${v}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`;
  if (AUTH && p === '/api/v1/auth/login' && m === 'POST') {
    const b = await body(req), r = AUTH.login({ password: String(b.password ?? ''), code: String(b.code ?? ''), ip: clientIp(req) });
    if (r.locked) throw new Problem(429, 'Too many attempts', 'Wait 15 minutes and try again.');
    if (!r.ok) throw new Problem(401, 'Sign in failed', 'Check the password and the code. A code can only be used once.');
    res.setHeader('set-cookie', cookie(r.token, r.maxAge)); return send(res, 200, { ok: true });
  }
  if (AUTH && ['/login.html', '/login.js', '/style.css'].includes(p) && m === 'GET') return serveStatic(res, p);
  if (!authed(req)) {
    if (AUTH) { if (m === 'GET' && !p.startsWith('/api/')) { res.writeHead(302, { location: '/login.html' }); return res.end(); } throw new Problem(401, 'Sign in required'); }
    res.setHeader('www-authenticate', 'Basic realm="Stock Explorer AI"'); throw new Problem(401, 'Sign in required');
  }
  if (AUTH && m === 'POST' && !String(req.headers['content-type'] || '').startsWith('application/json')) throw new Problem(415, 'JSON only'); // with SameSite=Strict, blocks cross-site form posts
  if (p === '/api/v1/auth/me') return send(res, 200, { required: !!AUTH });
  if (AUTH && p === '/api/v1/auth/logout' && m === 'POST') { AUTH.logout(sid(req)); res.setHeader('set-cookie', cookie('', 0)); return send(res, 200, { ok: true }); }
  let g;
  if (p === '/api/v1/version') return send(res, 200, { version: VERSION, deployment: (process.env.RAILWAY_DEPLOYMENT_ID || '').slice(0, 8) || null, startedAt: STARTED });
  if (p === '/api/v1/glossary') return send(res, 200, { version: GLOSSARY_VERSION, terms: Object.fromEntries(Object.entries(GLOSSARY).map(([k, [term, text]]) => [k, { term, text }])) });
  if (p === '/api/v1/broker' && m === 'GET') return send(res, 200, brokerView());
  // One stop for everything automatic. No code (stopping is always allowed) and not queued behind other broker passes, so it takes effect at once.
  if (p === '/api/v1/stop-all' && m === 'POST') return send(res, 200, await stopAll({ auto: AUTO, lc: LC }));
  // The go-live checklist: measured evidence plus the owner's own statements. It unlocks a next step, never a real order.
  if (p === '/api/v1/golive' && m === 'GET') {
    const D = Shadow.buildData(db);
    if (D && checked?.total !== D.total) checked = { total: D.total, result: signalCheck(D) }; // cached until a new session arrives
    const sig = checked?.result;
    return send(res, 200, GoLive.evaluate(GoLive.collect(db, process.env, { alertConfigured: !!ALERTS, haltNow: LC?.ex.halted() ?? null, paper: Shadow.compare(Shadow.load(db)?.nav),
      signal: sig ? { verdict: sig.verdict, decisionDays: sig.decisionDays } : null, feed: FeedCheck.report(db).summary })));
  }
  if (p === '/api/v1/execcheck' && m === 'GET') return send(res, 200, ExecCheck.report(db, Shadow.load(db))); // automatic practice buys against the paper run's own fills; read only
  if (p === '/api/v1/feedcheck' && m === 'GET') return send(res, 200, FeedCheck.report(db)); // practice fills against the data feed; read only
  if (p === '/api/v1/golive/attest' && m === 'POST') {
    const b = await body(req); if (!GoLive.attest(db, String(b.item), b.on === true)) throw new Problem(422, 'Unknown checklist item');
    return send(res, 200, { ok: true });
  }
  if (p === '/api/v1/instruments' && m === 'GET') return send(res, 200, Instruments.stored(db) ?? { ok: false, reason: 'NOT_CHECKED' });
  if (p === '/api/v1/instruments/check' && m === 'POST') { // read only: asks the practice broker for its instrument list
    if (!LC) throw new Problem(404, 'No demo broker is connected');
    return send(res, 200, await once(() => Instruments.verify({ db, adapter: LC.a, universe: Shadow.activeUniverse(db).filter(u => !Shadow.isUK(u[0])) })));
  }
  if (p === '/api/v1/alerts' && m === 'GET') return send(res, 200, ALERTS ? ALERTS.status() : { enabled: false });
  if (p === '/api/v1/alerts/test' && m === 'POST') { if (!ALERTS) throw new Problem(403, 'Phone alerts are not switched on', 'Set ALERT_NTFY_TOPIC on the server.'); return send(res, 200, await ALERTS.test()); }
  if (p === '/api/v1/certtest' && m === 'GET') return send(res, 200, CERT ? CERT.status() : { available: false });
  if (p === '/api/v1/certtest/arm' && m === 'POST') {
    if (!CERT) throw new Problem(403, 'Not available here', 'It needs the practice broker keys and AUTOTRADE_ALLOWED=yes on the server.');
    const b = await body(req);
    if (AUTH && !AUTH.stepUp(String(b.code ?? ''))) throw new Problem(403, 'A fresh code is needed', 'Enter the current code from your authenticator app. A code works once, so after signing in wait for the next one.');
    if (!process.env.EODHD_API_KEY) throw new Problem(403, 'No EODHD key', 'The test takes its price from EODHD. Set EODHD_API_KEY on the server.');
    const n = Math.min(20, Math.max(1, Math.floor(+b.count) || 3)), list = CERT.eligible().slice(0, n);
    if (!list.length) throw new Problem(409, 'No shares ready to test', 'Run the share check on the Practice account page first: only shares that passed it are offered.');
    const r = CERT.arm(list); if (!r.ok) throw new Problem(409, 'Not armed', r.reason === 'NOT_ALLOWED' ? 'Those shares are not eligible.' : 'A test is already armed or running.');
    return send(res, 200, CERT.status());
  }
  if (p === '/api/v1/certtest/auto' && m === 'POST') { // hands-off certification on or off: turning it on needs a fresh code, because it places practice orders without being asked each time
    if (!CERT) throw new Problem(403, 'Not available here', 'It needs the practice broker keys on the server.');
    const b = await body(req), on = b.on === true;
    if (on && AUTH && !AUTH.stepUp(String(b.code ?? ''))) throw new Problem(403, 'A fresh code is needed', 'Enter the current code from your authenticator app. A code works once, so after signing in wait for the next one.');
    CERT.setAuto(on); return send(res, 200, CERT.status());
  }
  if (p === '/api/v1/certtest/cancel' && m === 'POST') {
    if (!CERT) throw new Problem(403, 'Not available here', 'It needs the practice broker keys on the server.');
    if (!CERT.cancel().ok) throw new Problem(409, 'Cannot cancel', 'Only an armed test that has not ordered anything yet can be cancelled.');
    return send(res, 200, CERT.status());
  }
  if (p === '/api/v1/auto' && m === 'GET') return send(res, 200, autoView());
  if ((g = p.match(/^\/api\/v1\/auto\/(enable|disable)$/))) {
    if (m !== 'POST') throw new Problem(405, 'Method not allowed');
    if (!AUTO) throw new Problem(403, 'Automatic practice orders are not permitted on this server', autoView().reason);
    if (g[1] === 'enable' && AUTH && !AUTH.stepUp(String((await body(req)).code ?? ''))) throw new Problem(403, 'A fresh code is needed', 'Enter the current code from your authenticator app. A code works once, so after signing in wait for the next one.');
    AUTO.setEnabled(g[1] === 'enable'); // switching off never needs a code
    return send(res, 200, autoView());
  }
  if (g = p.match(/^\/api\/v1\/broker\/(sync|clear-halt)$/)) {
    if (m !== 'POST') throw new Problem(405, 'Method not allowed');
    if (!LC) throw new Problem(404, 'No demo broker is connected');
    if (g[1] === 'clear-halt' && AUTH && !AUTH.stepUp(String((await body(req)).code ?? ''))) throw new Problem(403, 'A fresh code is needed', 'Enter the current code from your authenticator app. A code works once, so after signing in wait for the next one.');
    const r = await once(() => g[1] === 'sync' ? LC.sync() : LC.clearHalt().then(cleared => ({ cleared })));
    return send(res, 200, { ...r, ...brokerView() });
  }
  // Real prices, paper money, no orders: nothing here can reach a broker.
  if (p === '/api/v1/shadow' && m === 'GET') return send(res, 200, { ...Shadow.view(db), auto: autoStatus() });
  if (p === '/api/v1/shadow/signal-check' && m === 'GET') { // replays scoring over stored history; cached until a new session arrives
    const D = Shadow.buildData(db); if (!D) throw new Problem(404, 'No stored prices', 'Fetch real prices first.');
    if (checked?.total !== D.total) checked = { total: D.total, result: signalCheck(D) };
    return send(res, 200, checked.result);
  }
  if (p === '/api/v1/shadow/council' && m === 'GET') { // research only: opinions, evidence and gates; sealed once per day
    const r = sealCouncil(); if (!r) throw new Problem(404, 'No stored prices', 'Fetch real prices first.');
    return send(res, 200, r);
  }
  if (p === '/api/v1/backup' && m === 'GET') { // a download of the evidence, without sign-in tables
    const tmp = path.join(dataDir, 'backups', 'download.tmp'); backup(db, tmp);
    try { const bytes = fs.readFileSync(tmp); res.setHeader('content-disposition', `attachment; filename="stock-explorer-${new Date().toISOString().slice(0, 10)}.db"`); return send(res, 200, bytes, 'application/vnd.sqlite3'); } finally { fs.rmSync(tmp, { force: true }); }
  }
  if (p === '/api/v1/research/long' && m === 'GET') return send(res, 200, longStatus());
  if (p === '/api/v1/research/long' && m === 'POST') {
    if (!process.env.EODHD_API_KEY) throw new Problem(403, 'No EODHD key', 'Set EODHD_API_KEY on the server first.');
    startLong(); return send(res, 200, longStatus());
  }
  if (p === '/api/v1/shadow/feeds' && m === 'GET') return send(res, 200, { keySet: !!process.env.EODHD_API_KEY, priceSource: Shadow.source(), ...Shadow.feedCompare(db) }); // second feed against Yahoo, comparison only
  if (p === '/api/v1/shadow/council/forward' && m === 'GET') { // sealed opinions against what happened next
    const D = Shadow.buildData(db); if (!D) throw new Problem(404, 'No stored prices', 'Fetch real prices first.');
    return send(res, 200, forward(db, D));
  }
  if (p === '/api/v1/shadow/update' && m === 'POST') {
    const last = db.prepare('select max(fetched) f from shadow_fetch').get().f;
    if (last && Date.now() - Date.parse(last) < 300000) return send(res, 200, shadowReply({ ok: true, steps: 0, note: 'Prices were fetched less than 5 minutes ago, so nothing was requested.' }));
    const r = await runShadow();
    return send(res, r.ok ? 200 : 502, shadowReply(r));
  }
  if (p === '/api/v1/shadow/reset' && m === 'POST') {
    const b = await body(req);
    if (b.confirm !== true) throw new Problem(422, 'Confirmation needed', 'Send confirm: true. This deletes the stored prices and the paper portfolio.');
    if (AUTH && !AUTH.stepUp(String(b.code ?? ''))) throw new Problem(403, 'A fresh code is needed', 'Enter the current code from your authenticator app. A code works once, so after signing in wait for the next one.');
    Shadow.reset(db); return send(res, 200, shadowReply({ ok: true }));
  }
  if (p === '/api/v1/metrics') return send(res, 200, METRIC_IDS);
  if (g = p.match(/^\/api\/v1\/metrics\/([a-z_]+)\/explanation$/)) {
    const s = load(url.searchParams.get('run') || ''); if (!s) throw new Problem(404, 'Run not found');
    return send(res, 200, explain(s, g[1], url.searchParams.get('symbol')));
  }
  if (p === '/api/v1/simulations' && m === 'GET') return send(res, 200, db.prepare('select id from runs order by created desc limit 50').all().map(r => summary(load(r.id))));
  if (p === '/api/v1/simulations' && m === 'POST') return send(res, 201, view(create(validate(await body(req)))));
  if (g = p.match(/^\/api\/v1\/simulations\/(\w+)(?:\/([a-z-]+))?$/)) {
    const s = load(g[1]); if (!s) throw new Problem(404, 'Run not found');
    const act = g[2];
    if (!act && m === 'GET') return send(res, 200, view(s));
    if (act === 'export' && m === 'GET') {
      res.setHeader('content-disposition', `attachment; filename="simulation-${s.id}.json"`);
      return send(res, 200, { watermark: 'SIMULATED. Fictional data. Not a trading record.', mode: E.MODE, config: s.cfg, hashes: { run: summary(s).runHash, policy: E.POLICY_HASH }, journal: s.journal, orders: s.orders, fills: s.fills, ledger: s.ledger, nav: s.nav });
    }
    if (m !== 'POST') throw new Problem(405, 'Method not allowed');
    if (act === 'step') {
      const b = await body(req), n = b.days === 'end' ? E.TOTAL : Number(b.days);
      if (!Number.isInteger(n) || n < 1 || n > 400) throw new Problem(422, 'Invalid days', 'Days must be a whole number from 1 to 400, or "end".');
      E.advance(s, n);
    } else if (act === 'fork') {
      const b = await body(req); return send(res, 201, view(Object.assign(create(validate({ ...s.cfg, ...b }), s.id), { parent: s.id })));
    } else if (!E.control(s, act)) throw new Problem(404, 'Unknown action');
    save(s); return send(res, 200, view(s));
  }
  serveStatic(res, p);
}
function serveStatic(res, p) {
  const f = path.join(root, 'public', p === '/' ? 'index.html' : p);
  if (!f.startsWith(path.join(root, 'public')) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) throw new Problem(404, 'Not found');
  send(res, 200, fs.readFileSync(f), MIME[path.extname(f)] || 'application/octet-stream');
}

http.createServer((req, res) => route(req, res, new URL(req.url, 'http://x')).catch(e => {
  if (!(e instanceof Problem)) console.error(e);
  send(res, e.status || 500, { type: 'about:blank', title: e.status ? e.message : 'Server error', status: e.status || 500, detail: e.detail }, 'application/problem+json');
})).listen(process.env.PORT || 8070, HOST, () => console.log(`Stock Explorer AI (SYNTHETIC_DEMO) on ${HOST}:${process.env.PORT || 8070}`));
