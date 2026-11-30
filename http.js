import { createHash, timingSafeEqual } from 'node:crypto';

export const json = (status, body, headers = {}) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });

export function clientIp(request) {
  const f = request.headers.get('x-forwarded-for') || request.headers.get('x-real-ip') || '';
  return (f.split(',')[0] || '').trim() || 'unknown';
}

export function siteUrl(request) {
  if (process.env.SITE_URL) return process.env.SITE_URL.replace(/\/$/, '');
  const host = request.headers.get('x-forwarded-host') || request.headers.get('host') || new URL(request.url).host;
  const proto = request.headers.get('x-forwarded-proto') || (/^localhost|^127\./.test(host) ? 'http' : 'https');
  return `${proto}://${host}`;
}

// Compares two secrets without leaking how many characters matched.
export function sameSecret(a, b) {
  const ha = createHash('sha256').update(String(a)).digest(), hb = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(ha, hb);
}

export function adminOk(request) {
  const key = process.env.ADMIN_KEY || '';
  if (key.length < 12) return { ok: false, status: 503, error: 'Admin is switched off: set ADMIN_KEY (at least 12 characters)' };
  return sameSecret(request.headers.get('x-admin-key') || '', key) ? { ok: true } : { ok: false, status: 401, error: 'Wrong admin key' };
}
