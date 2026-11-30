// GET  /api/order?id=...                 : has this order been paid and turned into leaves yet?
// POST /api/order {id, action:'cancel'}  : buyer backed out of Stripe's page, so give their spots back.
// The order id is a long random code that only the buyer's browser knows.
import { getOrder, releaseOrder } from '../lib/store.js';
import { expireCheckoutSession } from '../lib/stripe.js';
import { json } from '../lib/http.js';

const ID = /^[a-f0-9]{24}$/;

export async function GET(request) {
  const id = new URL(request.url).searchParams.get('id') || '';
  if (!ID.test(id)) return json(400, { error: 'Bad id' });
  try {
    const o = await getOrder(id);
    if (!o) return json(404, { error: 'Unknown order' });
    return json(200, { status: o.status, qty: o.qty, nStart: o.nStart || null });
  } catch (e) { console.error(e); return json(500, { error: 'Try again' }); }
}

export async function POST(request) {
  let body; try { body = await request.json(); } catch { return json(400, { error: 'Bad request' }); }
  if (!ID.test(body.id || '') || body.action !== 'cancel') return json(400, { error: 'Bad request' });
  try {
    const order = await releaseOrder(body.id, 'canceled');
    if (order && order.sessionId) await expireCheckoutSession(order.sessionId).catch(() => {});   // so it cannot be paid after backing out
    return json(200, { released: !!order });
  } catch (e) { console.error(e); return json(500, { error: 'Try again' }); }
}
