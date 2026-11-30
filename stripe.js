// Minimal Stripe client using plain fetch, so there is nothing to install.
import { createHmac, timingSafeEqual } from 'node:crypto';

const base = () => (process.env.STRIPE_API_BASE || 'https://api.stripe.com').replace(/\/$/, '');

async function call(method, path, params, idempotencyKey) {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error('STRIPE_SECRET_KEY is not set');
  const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/x-www-form-urlencoded' };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const body = params ? new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString() : undefined;
  const res = await fetch(base() + path, { method, headers, body });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error('Stripe error: ' + ((data.error && data.error.message) || res.status));
  return data;
}

export const createCheckoutSession = (params, idempotencyKey) => call('POST', '/v1/checkout/sessions', params, idempotencyKey);
export const expireCheckoutSession = (id) => call('POST', `/v1/checkout/sessions/${encodeURIComponent(id)}/expire`);

// Checks that a webhook really came from Stripe. Stripe signs "<timestamp>.<raw body>" with your webhook
// secret (whsec_...). The body must be the exact raw text, so never parse it before calling this.
export function verifyWebhook(rawBody, header, secret, nowSec = Math.floor(Date.now() / 1000), toleranceSec = 300) {
  if (!rawBody || !header || !secret) return false;
  const parts = String(header).split(',').map(p => p.trim().split('='));
  const t = (parts.find(p => p[0] === 't') || [])[1];
  const sigs = parts.filter(p => p[0] === 'v1').map(p => p[1]);
  if (!t || !sigs.length || !/^\d+$/.test(t)) return false;
  if (Math.abs(nowSec - Number(t)) > toleranceSec) return false;   // too old: could be someone replaying a captured request
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  const eb = Buffer.from(expected);
  return sigs.some(s => { const sb = Buffer.from(s || ''); return sb.length === eb.length && timingSafeEqual(sb, eb); });
}
