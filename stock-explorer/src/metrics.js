// Backend-owned metric registry (FR-092..FR-100). The browser never recomputes these.
import { MODE, MODELS, POLICY_HASH, POLICY, holdings, short, dateOf, roundTrip } from './engine.js';

const gbp = p => `£${(p / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const VERSION = '1.0.0';

const REG = {
  total_value: { unit: 'GBP', formula: 'cash + sum(shares x latest price x pound rate)', caveat: 'Fictional prices. Not a record of any real account.',
    calc: s => { const d = s.cursor - 1, p = holdings(s, d); return { inputs: [['Cash', gbp(s.cash)], ['Shares value', gbp(p)]], out: gbp(s.cash + p), round: 'Whole pence' }; } },
  cash: { unit: 'GBP', formula: 'sum of every cash ledger entry', caveat: 'Includes the starting balance, buys, sells, currency fees and stamp duty.',
    calc: s => ({ inputs: [['Ledger entries', String(s.ledger.length)]], out: gbp(s.cash), round: 'Whole pence' }) },
  exposure_pct: { unit: 'percent', formula: 'shares value / total value x 100', caveat: 'Pending buys are not counted until they fill. The hard limit counts them.',
    calc: s => { const d = s.cursor - 1, p = holdings(s, d), t = s.cash + p; return { inputs: [['Shares value', gbp(p)], ['Total value', gbp(t)]], out: `${(100 * p / t).toFixed(2)}%`, round: '2 decimal places' }; } },
  sim_pnl: { unit: 'GBP', formula: 'latest virtual total value - starting virtual balance', caveat: 'Costs (spread, slippage, currency fee, stamp duty) are already inside this figure. Hypothetical result.',
    calc: s => { const d = s.cursor - 1, t = s.cash + holdings(s, d), c = s.cfg.capital * 100; return { inputs: [['Latest total value', gbp(t)], ['Starting balance', gbp(c)]], out: gbp(t - c), round: 'Whole pence' }; } },
  drawdown_pct: { unit: 'percent', formula: '(highest value so far - latest value) / highest value so far x 100', caveat: 'Measured on closing values only.',
    calc: s => { const d = s.cursor - 1, t = s.cash + holdings(s, d); return { inputs: [['Highest value so far', gbp(s.hwm)], ['Latest value', gbp(t)]], out: `${(100 * (1 - t / s.hwm)).toFixed(2)}%`, round: '2 decimal places' }; } },
  trading_costs: { unit: 'GBP', formula: 'spread and slippage + currency fees + stamp duty', caveat: 'Spread and slippage are modelled, not charged by a broker. Currency fee 0.15%, stamp duty 0.5% on UK buys are demonstration assumptions.',
    calc: s => ({ inputs: [['Spread and slippage', gbp(s.costs.spreadSlip)], ['Currency fees', gbp(s.costs.fx)], ['Stamp duty', gbp(s.costs.duty)]], out: gbp(s.costs.spreadSlip + s.costs.fx + s.costs.duty), round: 'Whole pence' }) },
  ensemble_score: { unit: 'rank 0 to 100', formula: 'round(sum(model score x weight) / sum(weights of models that have a score))', param: 'symbol',
    caveat: 'A relative rank among the fictional shares today. It is not a chance of making a profit.',
    calc: (s, sym) => {
      const r = s.latest?.rows.find(q => q.symbol === sym);
      if (!r || r.score == null) return { status: 'not_reproducible', note: r ? `Not eligible: ${r.why.join(', ')}` : 'Unknown share' };
      const w = s.latest.weights;
      return { inputs: Object.keys(w).map(k => [`${MODELS[k].label} (weight ${w[k].toFixed(2)})`, r.models[k] == null ? 'not available' : r.models[k].toFixed(1)]),
        out: String(r.score), round: 'Nearest whole number', extra: { regime: s.latest.regime, asOf: s.latest.date } };
    } },
  forecast_return: { unit: 'percent over 10 sessions', formula: 'intercept + sum(weight x centred signal rank) over the 20 signals', param: 'symbol',
    caveat: 'Learned only from fictional data and checked only on fictional data. It says nothing about real markets. It is a forecast of gain, not a probability.',
    calc: (s, sym) => {
      const m = s.model, r = s.latest?.rows.find(q => q.symbol === sym);
      if (!m || m.status !== 'validated' || !r || r.pred == null) return { status: 'not_reproducible', note: m ? `The forecast model is ${m.status.replaceAll('_', ' ')}, so no forecast is shown.` : 'No forecast model exists yet.' };
      const cost = roundTrip(s.data, s.data.insts[r.i]);
      return { inputs: [['Model version', m.version], ['Trained on examples', String(m.n)], ['Trained on day', String(m.trainedDay - 149)], ['Newest outcome used', 'day ' + (m.lastLabelDay - 149)],
        ['Check on later data (rank correlation)', m.valIC.toFixed(3) + ' (needs ' + m.minIC + ')'], ['Estimated cost to buy and sell', (cost * 100).toFixed(2) + '%'], ['Forecast after costs', ((r.pred - cost) * 100).toFixed(2) + '%']],
        out: (r.pred > 0 ? '+' : '') + (r.pred * 100).toFixed(2) + '%', round: '2 decimal places', extra: { asOf: s.latest.date } };
    } },
  profit_probability: { unit: 'percent', formula: 'needs a calibrated probability model', caveat: 'A rank is not a probability. No calibrated model exists yet.',
    calc: () => ({ status: 'not_reproducible', note: 'Needs a calibrated model with out of sample evidence.' }) },
};
export const METRIC_IDS = Object.keys(REG).map(id => ({ id, unit: REG[id].unit, param: REG[id].param || null }));

export function explain(s, id, param) {
  const m = REG[id];
  if (!m) return { metricId: id, evidenceStatus: 'unavailable', output: null, note: 'Unknown metric.' };
  const asOf = dateOf(s.cursor - 1), r = m.calc(s, param);
  const body = { metricId: id, formulaVersion: VERSION, mode: MODE, unit: m.unit, asOf, formula: m.formula, caveats: [m.caveat],
    provenance: { dataset: short({ seed: s.cfg.seed, sc: s.cfg.scenario }), policyHash: POLICY_HASH, policyVersion: POLICY.version, source: 'Seeded fictional generator' } };
  if (r.status) return { ...body, evidenceStatus: r.status, output: null, inputs: [], note: r.note, calculationId: short({ id, asOf, param, v: VERSION }) };
  return { ...body, evidenceStatus: 'reproducible', inputs: r.inputs.map(([name, value]) => ({ name, value })), output: r.out, rounding: r.round, ...r.extra,
    calculationId: short({ id, asOf, param, out: r.out, v: VERSION }) };
}
