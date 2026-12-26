// Daily trigger for the real price fetch. Runs inside the server, no extra service. Restart safe: every attempt is stored, so a
// restart never repeats a finished day and a missed time is caught up on the next tick. A failure retries up to `retries`
// times a day: the first few `retryMs` apart, then every `slowMs`, so a slow provider is picked up without anyone pressing a button, and the last result stays visible so a quiet failure cannot hide.
// The session a morning run should find: the last weekday before today (UTC). A holiday also leaves it missing, which is why waiting is limited.
export const lastWeekday = d => { let t = Date.parse(d) - 864e5; while ([0, 6].includes(new Date(t).getUTCDay())) t -= 864e5; return new Date(t).toISOString().slice(0, 10); };
export function createScheduler({ db, at, run, now = Date.now, retries = 8, retryMs = 30 * 60e3, quick = 3, slowMs = 3 * 36e5 }) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(at))) throw new Error('SHADOW_AUTO must look like 07:00 (a time in UTC).');
  db.exec('create table if not exists shadow_auto(id integer primary key autoincrement, day text not null, at integer not null, ok integer not null, steps integer, detail text)');
  const [hh, mm] = at.split(':').map(Number), day = t => new Date(t).toISOString().slice(0, 10);
  let busy = false;

  async function tick() {
    const t = now(), d = day(t);
    if (busy || t < Date.parse(d + 'T00:00:00Z') + (hh * 60 + mm) * 60000) return null; // not yet today's time
    const tried = db.prepare('select * from shadow_auto where day=? order by id').all(d);
    if (tried.some(r => r.ok) || tried.length >= retries || (tried.length && t - tried.at(-1).at < (tried.length < quick ? retryMs : slowMs))) return null;
    busy = true;
    try {
      let r; try { r = await run(); } catch (e) { r = { ok: false, issues: [String(e.message || e)] }; }
      // A fetch that works but finds no newer session than expected means the provider has not published yet (or it was a holiday): try again a few times, then accept it.
      const want = lastWeekday(d), late = !!(r.ok && r.asOf && r.asOf < want), wait = late && tried.length + 1 < quick; // a holiday looks the same as late, so waiting stays short
      const detail = !r.ok ? (r.issues || ['unknown']).join('; ').slice(0, 500) : wait ? `waiting for the ${want} session; the newest stored is ${r.asOf}` : late ? `no session newer than ${r.asOf} (expected ${want}): a market holiday, or the provider has not published it` : (r.asOf || '') + (r.replaced?.length ? '; ' + r.replaced.join('; ') : '');
      db.prepare('insert into shadow_auto(day,at,ok,steps,detail) values(?,?,?,?,?)').run(d, t, r.ok && !wait ? 1 : 0, r.steps ?? 0, detail);
      return r;
    } finally { busy = false; }
  }
  const status = () => {
    const l = db.prepare('select * from shadow_auto order by id desc limit 1').get();
    return { enabled: true, at, last: l ? { tries: db.prepare('select count(*) n from shadow_auto where day=?').get(l.day).n, day: l.day, at: new Date(l.at).toISOString(), ok: !!l.ok, steps: l.steps, detail: l.detail } : null };
  };
  return { tick, status };
}
