// One honest stop for everything automatic. Pressing it does exactly four things, in this order, and says what it did:
//  1. switches automatic orders off,
//  2. blocks every new entry from any path (a halt that only a fresh authenticator code can lift),
//  3. cancels buy orders still resting unfilled at the broker,
//  4. leaves protective stops and exits alone: they only ever reduce risk, so stopping must never remove them.
// It needs no code (stopping is always allowed); starting again does. It touches the practice account only, like everything else here.
import { symbolFor } from './instruments.js';

export async function stopAll({ auto, lc }) {
  const out = { nothing: !auto && !lc, autoWasOn: false, halted: false, cancelled: [], failed: [] };
  if (out.nothing) return out;
  if (auto) { out.autoWasOn = auto.enabled(); auto.setEnabled(false, 'kill switch'); auto.log('KILL', null, 'stop all trading pressed'); }
  if (lc) {
    lc.ex.halt('OWNER_KILL_SWITCH'); out.halted = true;
    const resting = lc.db.prepare("select ticker, broker_id from intents where side='BUY' and type='LIMIT' and state='ACCEPTED' and broker_id is not null").all();
    for (const o of resting) {
      const r = await lc.a.cancel(o.broker_id), sym = symbolFor(o.ticker);
      // The broker answers a cancel with an empty 200, which the adapter reports as an unreadable body: that is the success case.
      (r.kind === 'ok' || (r.kind === 'ambiguous' && r.reason === 'BAD_RESPONSE_BODY') ? out.cancelled : out.failed).push(sym);
    }
    lc.ex.audit(null, 'KILL_SWITCH', `cancelled ${out.cancelled.length}, failed ${out.failed.length}`);
  }
  return out;
}
