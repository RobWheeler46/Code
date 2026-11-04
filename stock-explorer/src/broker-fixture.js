// In-memory stand-in for the Trading 212 demo API with fault injection (NFR-015). Test and development use only.
// It is my model of the API, shaped from the OpenAPI file; the real demo account will differ in places.
// Faults: 'timeout-after-accept' (order is placed, caller gets no answer), 'timeout-before-accept', '429', '500-after-accept', 'garbage-body', '400'.
export function createFixture() {
  const st = { orders: [], history: [], pos: {}, cash: 1000, posts: 0, nextId: 1000, faults: [], seen: [], instruments: [] };
  const json = (code, body) => new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } });
  const left = o => Math.abs(o.quantity) - Math.abs(o.filledQuantity); // the real broker reports a filled sell as a negative quantity
  const reserved = () => st.orders.filter(o => o.side === 'BUY').reduce((a, o) => a + left(o) * o.limitPrice, 0);
  const sellable = t => (st.pos[t] || 0) - st.orders.filter(o => o.ticker === t && o.side === 'SELL').reduce((a, o) => a + left(o), 0);
  const retire = (o, status, fill) => { st.orders.splice(st.orders.indexOf(o), 1); o.status = status; st.history.push({ order: { ...o }, fill }); };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url), method = init.method || 'GET', path = u.pathname.replace('/api/v0', '');
    st.seen.push({ method, url: String(url), auth: init.headers?.authorization });
    st.onRequest?.(method, path);
    if (!String(url).startsWith('https://demo.trading212.com/')) throw new Error('fixture: only the demo host exists');
    if (method === 'POST' && /^\/equity\/orders\/(limit|stop)$/.test(path)) {
      st.posts++;
      const fault = st.faults.shift(), b = JSON.parse(init.body);
      if (fault === '429') return json(429, {});
      if (fault === '400') return json(400, {});
      if (fault === 'timeout-before-accept') throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      if (b.quantity < 0 && -b.quantity > sellable(b.ticker) + 1e-9) return json(400, { code: 'SellingEquityNotOwned' });
      const type = path.endsWith('limit') ? 'LIMIT' : 'STOP';
      const o = { id: st.nextId++, ticker: b.ticker, instrument: { ticker: b.ticker }, type, side: b.quantity > 0 ? 'BUY' : 'SELL', quantity: b.quantity, filledQuantity: 0, status: 'NEW',
        createdAt: new Date().toISOString(), limitPrice: b.limitPrice, stopPrice: b.stopPrice, timeInForce: b.timeValidity, initiatedFrom: 'API' };
      st.orders.push(o);
      if (fault === 'timeout-after-accept') throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      if (fault === '500-after-accept') return json(500, {});
      if (fault === 'garbage-body') return new Response('<html>', { status: 200 });
      return json(200, o);
    }
    if (method === 'GET' && path === '/equity/orders') return json(200, st.orders);
    if (method === 'GET' && path === '/equity/history/orders') return json(200, { items: [...st.history].reverse() });
    if (method === 'GET' && path === '/equity/positions') return json(200, Object.entries(st.pos).filter(([, q]) => q > 1e-9).map(([t, q]) => ({ instrument: { ticker: t }, quantity: q, quantityAvailableForTrading: q })));
    if (method === 'DELETE' && /^\/equity\/orders\/\d+$/.test(path)) {
      const o = st.orders.find(x => x.id === +path.split('/').pop());
      if (!o) return json(404, {});
      retire(o, 'CANCELLED'); return new Response(null, { status: 200 }); // the real API documents a bare 200
    }
    if (method === 'GET' && path === '/equity/metadata/instruments') return st.instrumentsStatus ? json(st.instrumentsStatus, {}) : json(200, st.instruments);
    if (method === 'GET' && path === '/equity/account/summary') return json(200, { currency: 'GBP', cash: { availableToTrade: st.cash - reserved(), reservedForOrders: reserved() }, totalValue: st.cash });
    return json(404, {});
  };
  // Fill an order, wholly or by `qty` shares (partial). Price is the order's limit or stop price.
  st.fill = (id, qty) => {
    const o = st.orders.find(x => x.id === id), q = Math.min(qty ?? left(o), left(o)), px = o.limitPrice ?? o.stopPrice, sg = o.side === 'BUY' ? 1 : -1;
    o.filledQuantity += sg * q; st.pos[o.ticker] = (st.pos[o.ticker] || 0) + sg * q; st.cash -= sg * q * px;
    if (left(o) <= 1e-9) retire(o, 'FILLED', { price: px, quantity: q, filledAt: st.fillAt ?? new Date().toISOString() }); else o.status = 'PARTIALLY_FILLED';
  };
  st.foreign = o => st.orders.push({ id: st.nextId++, status: 'NEW', createdAt: new Date().toISOString(), initiatedFrom: 'IOS', filledQuantity: 0, ...o });
  return { fetchImpl, st };
}
