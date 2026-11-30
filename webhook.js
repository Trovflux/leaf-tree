// POST /api/webhook : Stripe calls this when someone pays. This is what puts leaves on the tree.
// Add it in Stripe (Developers > Webhooks) for the events: checkout.session.completed and checkout.session.expired.
import { verifyWebhook } from '../lib/stripe.js';
import { fulfil, releaseOrder } from '../lib/store.js';
import { json } from '../lib/http.js';

export async function POST(request) {
  const raw = await request.text();                       // must stay as the exact raw text for the signature check
  if (!verifyWebhook(raw, request.headers.get('stripe-signature'), process.env.STRIPE_WEBHOOK_SECRET)) {
    return json(400, { error: 'Bad signature' });
  }
  let event;
  try { event = JSON.parse(raw); } catch { return json(400, { error: 'Bad body' }); }
  const obj = event && event.data && event.data.object;
  if (!obj) return json(200, { received: true });
  const orderId = obj.client_reference_id || (obj.metadata && obj.metadata.order);

  try {
    if ((event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') && obj.payment_status === 'paid') {
      if (!orderId) return json(200, { received: true, ignored: 'not a leaf order' });
      const r = await fulfil(orderId, obj.id);
      if (r === 'busy') return json(503, { error: 'Busy, retry' });          // Stripe retries automatically
      return json(200, { received: true, result: r });
    }
    if (event.type === 'checkout.session.expired' && orderId) {
      await releaseOrder(orderId, 'expired');
      return json(200, { received: true });
    }
    return json(200, { received: true });
  } catch (e) {
    console.error('webhook failed', event.type, orderId, e);
    return json(500, { error: 'Failed, please retry' });                      // non-200 makes Stripe try again later
  }
}
