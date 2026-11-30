// POST /api/checkout : the buyer picked how many leaves, their colours, name and message.
// We check it all, hold their spots, and ask Stripe for a payment page. The page then sends them there.
import { randomBytes } from 'node:crypto';
import { SLOTS, FOUNDERS, FOUNDER_CAP, TOTAL, getState, usedSlots, freeCluster, holdSlots, dropHold, saveOrder, allow } from '../lib/store.js';
import { cleanName, cleanMessage, isColor } from '../lib/sanitize.js';
import { createCheckoutSession } from '../lib/stripe.js';
import { redis } from '../lib/redis.js';
import { json, clientIp, siteUrl } from '../lib/http.js';

const same = (a, b) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);

export async function POST(request) {
  let body;
  try { body = await request.json(); } catch { return json(400, { error: 'Bad request' }); }
  if (!process.env.STRIPE_PRICE_ID || !process.env.STRIPE_SECRET_KEY) return json(503, { error: 'Payments are not set up yet' });

  try {
    if (!(await allow('checkout:' + clientIp(request), 10, 600))) return json(429, { error: 'Too many attempts. Please wait a few minutes.' });

    const qty = Number(body.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > TOTAL) return json(400, { error: 'Choose a number of leaves' });
    if (!Array.isArray(body.colors) || body.colors.length !== qty || !body.colors.every(isColor)) return json(400, { error: 'Every leaf needs a colour' });
    if (!Array.isArray(body.slots) || body.slots.length !== qty || !body.slots.every(Number.isInteger)) return json(400, { error: 'Bad request' });
    const name = cleanName(body.name), msg = cleanMessage(body.msg);

    const state = await getState(true);
    const used = usedSlots(state);
    if (used.size >= SLOTS.length) return json(409, { error: 'The tree is full!' });
    if (qty > SLOTS.length - used.size) return json(409, { error: `Only ${SLOTS.length - used.size} leaves are left`, refresh: true });
    if (used.size < FOUNDERS && qty > FOUNDER_CAP) return json(400, { error: `Founding leaves glow, so they are limited to ${FOUNDER_CAP} per person for now` });

    // The page worked out which spots you get. Make sure that is still true, so what you painted is what you get.
    const cluster = freeCluster(used, qty);
    if (!same(body.slots, cluster)) return json(409, { error: 'The tree grew while you were choosing. Your picture has been refreshed, check it and try again.', refresh: true });
    if (!(await holdSlots(cluster))) return json(409, { error: 'Someone just took those spots. Your picture has been refreshed, check it and try again.', refresh: true });

    const id = randomBytes(12).toString('hex');
    const order = { id, qty, slots: cluster, colors: body.colors.map(c => c.toLowerCase()), name, msg, status: 'pending', created: Date.now() };
    await saveOrder(order);

    let session;
    try {
      const site = siteUrl(request);
      session = await createCheckoutSession({
        mode: 'payment',
        'line_items[0][price]': process.env.STRIPE_PRICE_ID,
        'line_items[0][quantity]': qty,
        success_url: `${site}/?paid=${id}`,
        cancel_url: `${site}/?canceled=${id}`,
        client_reference_id: id,
        'metadata[order]': id,
        'payment_intent_data[description]': `Leaf Tree: ${qty} leaf${qty === 1 ? '' : 's'}`,
        expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
      }, 'leaf-' + id);
    } catch (e) {
      console.error('stripe session failed', e);
      await dropHold(cluster); await redis('DEL', `order:${id}`);
      return json(502, { error: 'Could not start the payment. Please try again.' });
    }
    order.sessionId = session.id; await saveOrder(order);
    return json(200, { url: session.url, order: id });
  } catch (e) {
    console.error('checkout failed', e);
    return json(500, { error: 'Something went wrong. Please try again.' });
  }
}
