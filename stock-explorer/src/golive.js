// The go-live checklist: what has to be true before real money is even discussed. Each item is either measured from the system's own
// records (automatic) or an owner statement (manual, ticked on the screen). Nothing here switches anything on: passing every item only
// unlocks the next STEP, which is a separate live deployment that does not exist in this app. Thresholds are fixed here, in plain sight.
import { symbolFor } from './instruments.js';

const DAY = 864e5, WEEKDAY = d => { const x = new Date(d).getUTCDay(); return x >= 1 && x <= 5; };
export const LIMITS = { practiceWeekdays: 20, windowDays: 30, roundTrips: 3, certified: 3, alertDays: 30, killDays: 90, paperSessions: 60, feedFills: 10, feedOpenGapPct: 0.5 };
export const MANUAL = [
  ['terms', 'I have read Trading 212\'s terms and automated trading is allowed on my account type.'],
  ['account', 'My live account is a type the API supports (Invest or Stocks ISA), and I know live keys are separate from practice keys.'],
  ['datafeed', 'The price data I rely on comes from a provider whose licence allows automated personal trading and storing the data, not an unofficial source.'],
  ['loss', 'I have written down the most I am willing to lose, and the live limits will sit below it.'],
  ['separate', 'Live will be a separate deployment with its own address, sign-in and keys, never this app.'],
  ['approval', 'Live will start in propose and approve mode with tiny limits, and I accept that.'],
];

export function init(db) { db.exec('create table if not exists golive_manual(item text primary key, at integer not null)'); }
export const manual = db => { init(db); return Object.fromEntries(db.prepare('select item, at from golive_manual').all().map(r => [r.item, r.at])); };
export function attest(db, item, on, now = Date.now()) {
  init(db); if (!MANUAL.some(m => m[0] === item)) return false;
  if (on) db.prepare('insert or replace into golive_manual values(?,?)').run(item, now); else db.prepare('delete from golive_manual where item=?').run(item);
  return true;
}

// Distinct weekdays on which automatic orders were switched on during the window, from the on and off events in the log.
export function weekdaysOn(events, from, to) {
  const days = new Set(); let start = null;
  const sod = t => Math.floor(t / DAY) * DAY; // start of that UTC day
  const cover = (a, b) => { for (let d = sod(Math.max(a, from)); d <= Math.min(b, to); d += DAY) if (WEEKDAY(d)) days.add(new Date(d).toISOString().slice(0, 10)); };
  for (const e of [...events].sort((a, b) => a.at - b.at)) {
    if (e.kind === 'ENABLED' && start == null) start = e.at;
    if (e.kind === 'DISABLED' && start != null) { cover(start, e.at); start = null; }
  }
  if (start != null) cover(start, to);
  return days.size;
}

// Gather the evidence. `extra` carries what only the server knows (paper comparison, signal check verdict, alerts configured, current halt).
export function collect(db, env = {}, extra = {}, now = Date.now()) {
  const q = (sql, ...a) => { try { return db.prepare(sql).all(...a); } catch { return []; } }, one = (sql, ...a) => q(sql, ...a)[0];
  const since = now - LIMITS.windowDays * DAY;
  const cert = new Set((env.T212_CERTIFIED || '').split(',').filter(Boolean)), both = [...cert].filter(c => c.startsWith('LIMIT:') && cert.has('STOP:' + c.slice(6))).map(c => c.slice(6));
  const checks = Object.fromEntries(q('select symbol, ok from instrument_check').map(r => [r.symbol, !!r.ok]));
  const audit = q("select at, event, detail from broker_audit where event in ('HALT','HALT_CLEARED','KILL_SWITCH') order by seq");
  return {
    now, weekdaysOn: weekdaysOn(q("select at, kind from auto_log where kind in ('ENABLED','DISABLED') order by id"), since, now),
    halts: audit.filter(a => a.event === 'HALT' && a.at >= since && a.detail !== 'OWNER_KILL_SWITCH').map(a => a.detail),
    unknownNow: one("select count(*) n from intents where state in ('UNKNOWN','SUBMITTING')")?.n ?? 0,
    roundTrips: one(`select count(*) n from intents e join lc_fill f on f.key=e.key where e.side='BUY' and cast(f.filled as real)>0 and exists
      (select 1 from intents s join lc_fill sf on sf.key=s.key where s.decision=e.key and s.side='SELL' and cast(sf.filled as real)>0)`)?.n ?? 0,
    certified: both, uncheckedOrBad: both.filter(t => checks[symbolFor(t)] !== true).map(symbolFor),
    alertConfigured: !!extra.alertConfigured, alertTestRecent: !!one("select 1 x from alerts_sent where key like 'test:%' and at>=?", now - LIMITS.alertDays * DAY),
    killTested: (() => { const k = audit.filter(a => a.event === 'KILL_SWITCH' && a.at >= now - LIMITS.killDays * DAY).at(-1); return !!k && audit.some(a => a.event === 'HALT_CLEARED' && a.at >= k.at) && !extra.haltNow; })(),
    paper: extra.paper ?? null, signal: extra.signal ?? null, feed: extra.feed ?? null, manual: manual(db),
  };
}

// Pure: inputs -> items. Each says what is needed, what was found, and whether it passes.
export function evaluate(i) {
  const L = LIMITS, item = (id, title, kind, ok, evidence) => ({ id, title, kind, ok: !!ok, evidence });
  const auto = [
    item('practice_days', `Automatic orders on for at least ${L.practiceWeekdays} weekdays in the last ${L.windowDays} days, with no halt`, 'auto', i.weekdaysOn >= L.practiceWeekdays && i.halts.length === 0,
      `${i.weekdaysOn} weekday${i.weekdaysOn === 1 ? '' : 's'} on; ${i.halts.length ? `${i.halts.length} halt${i.halts.length === 1 ? '' : 's'}: ${[...new Set(i.halts)].join(', ')}` : 'no halts'}`),
    item('matched', 'Nothing left in an unknown state, and at least ' + L.roundTrips + ' complete round trips (buy, stop, exit) on the practice account', 'auto', i.unknownNow === 0 && i.roundTrips >= L.roundTrips,
      `${i.roundTrips} complete round trip${i.roundTrips === 1 ? '' : 's'}; ${i.unknownNow} unknown order${i.unknownNow === 1 ? '' : 's'} now`),
    item('certified', `At least ${L.certified} shares certified for both buy and stop`, 'auto', i.certified.length >= L.certified, `${i.certified.length} certified${i.certified.length ? ': ' + i.certified.map(symbolFor).join(', ') : ''}`),
    item('instruments', 'The instrument check passes for every certified share', 'auto', i.certified.length > 0 && i.uncheckedOrBad.length === 0,
      !i.certified.length ? 'Nothing certified yet' : i.uncheckedOrBad.length ? `Not passed or not checked: ${i.uncheckedOrBad.join(', ')}` : 'All passed'),
    item('alerts', `A phone alert test was sent in the last ${L.alertDays} days`, 'auto', i.alertConfigured && i.alertTestRecent, !i.alertConfigured ? 'Phone alerts are not switched on' : i.alertTestRecent ? 'Test sent recently' : 'No recent test'),
    item('kill', `Stop all trading was used and then cleared again, in the last ${L.killDays} days`, 'auto', i.killTested, i.killTested ? 'Tested and cleared' : 'Not tested yet'),
    item('feed', `The price feed agrees with real practice fills: at least ${L.feedFills} compared, none outside the day's range, and an average gap at the open under ${L.feedOpenGapPct} percent`, 'auto',
      (i.feed?.compared ?? 0) >= L.feedFills && i.feed.outOfRange === 0 && (i.feed.atOpenCount === 0 || i.feed.meanAbsOpenDiffPct <= L.feedOpenGapPct),
      !i.feed || !i.feed.fills ? 'No practice fills compared yet' : `${i.feed.compared} fill${i.feed.compared === 1 ? '' : 's'} compared, ${i.feed.outOfRange} outside the range, ${i.feed.atOpenCount ? `average gap at the open ${i.feed.meanAbsOpenDiffPct.toFixed(2)} percent` : 'none at the open yet'}${i.feed.pending ? `, ${i.feed.pending} waiting for the feed` : ''}`),
    item('paper_days', `The real prices paper run has at least ${L.paperSessions} sessions`, 'auto', (i.paper?.days ?? 0) >= L.paperSessions, `${i.paper?.days ?? 0} session${i.paper?.days === 1 ? '' : 's'} so far`),
    item('paper_level', 'Over that run the paper portfolio is at least level with simply holding everything equally', 'auto', (i.paper?.days ?? 0) >= L.paperSessions && i.paper.diffPct >= 0,
      i.paper ? `${i.paper.diffPct >= 0 ? '+' : ''}${i.paper.diffPct.toFixed(2)}% against holding, over ${i.paper.days} session${i.paper.days === 1 ? '' : 's'}` : 'No paper run yet'),
    item('signal', 'The signal check shows some evidence that scores predict results (supports or weak)', 'auto', ['supports', 'weak'].includes(i.signal?.verdict),
      i.signal ? `Verdict: ${String(i.signal.verdict).replaceAll('_', ' ')}, over ${i.signal.decisionDays} days` : 'Not run'),
  ];
  const manualItems = MANUAL.map(([id, title]) => item(id, title, 'manual', !!i.manual[id], i.manual[id] ? `Ticked ${new Date(i.manual[id]).toISOString().slice(0, 10)}` : 'Not ticked'));
  const items = [...auto, ...manualItems], met = items.filter(x => x.ok).length;
  return { items, met, total: items.length, ready: met === items.length,
    next: met === items.length ? 'Every item is met. The next step is a separate live deployment, which does not exist yet. Nothing in this app can place a real order.' : 'Not ready. Each unmet item says what is missing.' };
}
