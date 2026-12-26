// The two summaries that mean nobody has to open the app: one each weekday after the US open, and a scorecard each Saturday.
// Like every alert they carry share symbols, share counts and percentages, never balances or account details.
import { compare } from './shadow.js';

const pc = x => (x > 0 ? '+' : '') + x.toFixed(1) + '%';
const against = (nav, what) => { if (nav.length < 2) return `${what}: not enough sessions yet.`; const c = compare(nav); return `${what}: picks ${pc(c.paperPct)}, just holding ${pc(c.benchPct)}.`; };
const state = s => s.halt ? `STOPPED: ${s.halt.replaceAll('_', ' ').toLowerCase()}.` : s.stale ? `PAUSED: prices are ${s.stale.days} days old.` : s.auto ? 'Running.' : 'Automatic orders are off.';
const held = s => s.holdings.length ? 'Holding ' + s.holdings.map(h => `${h.qty} ${h.symbol}${h.covered ? '' : ' (NO FULL STOP)'}`).join(', ') + '.' : 'Holding nothing.';

export function dailyMessage(s, now) {
  const day = new Date(now).toISOString().slice(0, 10), today = s.log.filter(l => new Date(l.at).toISOString().slice(0, 10) === day);
  const moves = today.length ? today.map(l => String(l.detail)).join('; ').slice(0, 200) + '.' : 'No orders today.';
  return [state(s), `Prices to ${s.nav.at(-1)?.date ?? 'none'}.`, moves, held(s), against(s.nav, 'Since the start')].join(' ');
}
export function weeklyMessage(s) {
  const buys = s.log.filter(l => l.kind === 'BUY').length;
  return [against(s.nav.slice(-6), 'Last 5 sessions'), against(s.nav, `All ${Math.max(0, s.nav.length - 1)} sessions`), `Practice orders this week: ${buys}.`, held(s), state(s)].join(' ');
}

// Sends what is due and remembers it once it has gone, so a failed send is retried and a restart does not repeat it.
export async function digest(alerts, snap, now = Date.now()) {
  const d = new Date(now), day = d.toISOString().slice(0, 10), dow = d.getUTCDay(), hour = d.getUTCHours();
  const due = dow >= 1 && dow <= 5 && hour >= 15 ? 'daily' : dow === 6 && hour >= 9 ? 'weekly' : null; // 15:00 UTC is after the US open all year
  if (!due || alerts.state(due + 'Sent') === day) return null;
  const s = snap(), r = await alerts.send(due === 'daily'
    ? { key: 'daily:' + day, title: 'Today in Stock Explorer', message: dailyMessage(s, now), priority: 3, tags: 'bar_chart' }
    : { key: 'weekly:' + day, title: 'Weekly scorecard', message: weeklyMessage(s), priority: 3, tags: 'trophy' });
  if (r.sent) alerts.state(due + 'Sent', day);
  return r;
}
