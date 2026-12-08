// Phone alerts through ntfy (a free push service, no account): you subscribe to a long random topic in their phone app.
// Off unless ALERT_NTFY_TOPIC is set. Messages are short and carry no keys, balances or account details; share symbols and reasons only.
// The topic is the only thing protecting who can read them, so it must be long and random. A failed send never throws and is retried.
export function createAlerts({ db, topic, server = 'https://ntfy.sh', fetchImpl = globalThis.fetch, now = Date.now, cooldownMs = 6 * 3600e3, timeoutMs = 8000 }) {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(String(topic))) throw new Error('ALERT_NTFY_TOPIC must be 16 to 64 letters, digits, dashes or underscores. It is the only secret protecting your alerts, so make it long and random.');
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(server)) throw new Error('ALERT_NTFY_SERVER must be an https address with no path.');
  db.exec('create table if not exists alerts_sent(key text primary key, at integer not null); create table if not exists alerts_state(name text primary key, value text)');
  const lastSent = () => db.prepare('select max(at) at from alerts_sent').get().at;

  // One alert. The same key is not sent again inside the cooldown; the cooldown starts only after a send that worked, so failures retry.
  async function send({ key, title, message, priority = 3, tags = '' }) {
    const at = db.prepare('select at from alerts_sent where key=?').get(key)?.at;
    if (at && now() - at < cooldownMs) return { sent: false, reason: 'COOLDOWN' };
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${server}/${topic}`, { method: 'POST', body: String(message), signal: ac.signal,
        headers: { Title: String(title).replace(/[^\x20-\x7e]/g, ''), Priority: String(priority), ...(tags ? { Tags: tags } : {}) } }); // header values must be plain ASCII
      if (!res.ok) return { sent: false, reason: 'HTTP_' + res.status };
      db.prepare('insert or replace into alerts_sent values(?,?)').run(key, now());
      return { sent: true };
    } catch (e) { return { sent: false, reason: e.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK' }; } finally { clearTimeout(t); }
  }
  const state = (name, value) => value === undefined ? db.prepare('select value from alerts_state where name=?').get(name)?.value ?? null
    : db.prepare('insert into alerts_state values(?,?) on conflict(name) do update set value=excluded.value').run(name, String(value));
  return { send, state, status: () => ({ enabled: true, server: server.replace(/^https:\/\//, ''), lastSent: lastSent() ? new Date(lastSent()).toISOString() : null }),
    test: () => send({ key: 'test:' + now(), title: 'Stock Explorer test', message: 'Phone alerts are working.', priority: 3, tags: 'white_check_mark' }) };
}

const label = s => String(s).replaceAll('_', ' ').toLowerCase();
const AUTO_LOG = { BUY: ['Practice order placed', 3, 'shopping_cart'], FILLED: ['Practice order filled', 3, 'white_check_mark'], STOP_PLACED: ['Stop placed', 2, 'shield'],
  EXIT: ['Practice exit started', 3, 'door'], EXIT_RETRY: ['Practice exit retried lower', 4, 'repeat'], BLOCKED: null, SKIP: null };

// Turns the system's current state into alerts. Pure apart from the sends, so it can be tested with plain objects.
export async function watch(alerts, snap) {
  const out = [];
  if (snap.halt) out.push({ key: `halt:${snap.halt}`, title: 'Trading halted', message: `Practice trading is stopped: ${label(snap.halt)}. Open the Safety controls screen.`, priority: 5, tags: 'rotating_light' });
  if (snap.unknown?.length) out.push({ key: 'unknown-order', title: 'Order result unknown', message: `${snap.unknown.length} practice order(s) have an unknown result and need checking.`, priority: 5, tags: 'warning' });
  for (const x of snap.failedExits ?? []) out.push({ key: `exit-failed:${x.entry}`, title: 'Practice exit did not fill', message: `${x.ticker}: the exit failed ${x.tries} times. The stop is back and the share is still held. Check the practice account.`, priority: 5, tags: 'warning' });
  for (const u of snap.unprotected ?? []) out.push({ key: `unprotected:${u.ticker}`, title: 'Position without a stop', message: `${u.ticker} is held without a full protective stop.`, priority: 5, tags: 'rotating_light' });
  if (snap.fetchFailed) out.push({ key: `fetch-failed:${snap.fetchFailed.day}`, title: 'Daily price fetch failed', message: `The daily real price fetch failed on ${snap.fetchFailed.day}: ${String(snap.fetchFailed.detail).slice(0, 120)}`, priority: 4, tags: 'warning' });
  if (snap.stale) out.push({ key: `stale-data:${snap.stale.date}`, title: 'Automatic buying paused', message: `Prices are ${snap.stale.days} days old (newest ${snap.stale.date}), so no automatic practice orders will be placed until a price fetch succeeds.`, priority: 4, tags: 'warning' });
  if (snap.replaced) out.push({ key: `replaced:${snap.replaced.day}`, title: 'Price history replaced', message: `The daily fetch on ${snap.replaced.day} took the provider's revised history for: ${String(snap.replaced.detail).split('; ').slice(1).join('; ').slice(0, 160)}`, priority: 3, tags: 'information_source' });
  for (const l of snap.autoLog ?? []) { const m = AUTO_LOG[l.kind]; if (m) out.push({ key: `auto-log:${l.id}`, title: m[0], message: String(l.detail).slice(0, 200), priority: m[1], tags: m[2] }); }
  const results = []; for (const a of out) results.push({ key: a.key, ...(await alerts.send(a)) });
  return results;
}
