// Pretend Redis and pretend Stripe, as tiny local web servers, so the real server code can be tested end to end
// without any real accounts or money.
import http from 'node:http';
import { createHmac } from 'node:crypto';

const listen = (handler) => new Promise((resolve) => {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
});
const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', c => b += c); req.on('end', () => r(b)); });

// ---------------- fake Redis (Upstash REST style) ----------------
export async function fakeRedis() {
  let kv, ttl, failures;
  const reset = () => { kv = new Map(); ttl = new Map(); failures = []; };
  reset();
  const live = (k) => { const e = ttl.get(k); if (e && e <= Date.now()) { kv.delete(k); ttl.delete(k); } return kv.has(k); };
  const cmdCount = {};
  function run(args) {
    const [cmd0, key, ...rest] = args; const cmd = cmd0.toUpperCase();
    cmdCount[cmd] = (cmdCount[cmd] || 0) + 1;
    const fi = failures.findIndex(f => f.cmd === cmd); if (fi >= 0) { failures.splice(fi, 1); throw new Error('injected failure for ' + cmd); }
    switch (cmd) {
      case 'GET': return live(key) ? kv.get(key) : null;
      case 'SET': {
        const nx = rest.some(x => String(x).toUpperCase() === 'NX'); const ex = rest.findIndex(x => String(x).toUpperCase() === 'EX');
        if (nx && live(key)) return null;
        kv.set(key, String(rest[0])); if (ex >= 0) ttl.set(key, Date.now() + Number(rest[ex + 1]) * 1000); else ttl.delete(key); return 'OK';
      }
      case 'DEL': { const had = live(key); kv.delete(key); ttl.delete(key); return had ? 1 : 0; }
      case 'INCR': case 'INCRBY': { const by = cmd === 'INCR' ? 1 : Number(rest[0]); const v = (live(key) ? Number(kv.get(key)) : 0) + by; kv.set(key, String(v)); return v; }
      case 'EXPIRE': ttl.set(key, Date.now() + Number(rest[0]) * 1000); return 1;
      case 'HSET': { const h = live(key) ? kv.get(key) : new Map(); let n = 0; for (let i = 0; i < rest.length; i += 2) { if (!h.has(String(rest[i]))) n++; h.set(String(rest[i]), String(rest[i + 1])); } kv.set(key, h); return n; }
      case 'HEXISTS': return live(key) && kv.get(key).has(String(rest[0])) ? 1 : 0;
      case 'HGETALL': { if (!live(key)) return []; const out = []; for (const [f, v] of kv.get(key)) out.push(f, v); return out; }
      case 'SADD': { const s = live(key) ? kv.get(key) : new Set(); let n = 0; for (const m of rest) if (!s.has(String(m))) { s.add(String(m)); n++; } kv.set(key, s); return n; }
      case 'SREM': { const s = live(key) ? kv.get(key) : new Set(); let n = 0; for (const m of rest) if (s.delete(String(m))) n++; return n; }
      case 'SMEMBERS': return live(key) ? [...kv.get(key)] : [];
      case 'ZADD': { // ZADD key [NX] score member ...
        const z = live(key) ? kv.get(key) : new Map(); let i = 0, nx = false;
        while (['NX', 'XX', 'CH', 'GT', 'LT'].includes(String(rest[i]).toUpperCase())) { if (String(rest[i]).toUpperCase() === 'NX') nx = true; i++; }
        let added = 0; for (; i + 1 < rest.length; i += 2) { const m = String(rest[i + 1]); if (nx && z.has(m)) continue; if (!z.has(m)) added++; z.set(m, Number(rest[i])); }
        kv.set(key, z); return added;
      }
      case 'ZREM': { const z = live(key) ? kv.get(key) : new Map(); let n = 0; for (const m of rest) if (z.delete(String(m))) n++; return n; }
      case 'ZREMRANGEBYSCORE': { const z = live(key) ? kv.get(key) : new Map(); const lo = rest[0] === '-inf' ? -Infinity : Number(rest[0]), hi = Number(rest[1]); let n = 0; for (const [m, s] of z) if (s >= lo && s <= hi) { z.delete(m); n++; } return n; }
      case 'ZRANGEBYSCORE': { const z = live(key) ? kv.get(key) : new Map(); const lo = Number(rest[0]), hi = rest[1] === '+inf' ? Infinity : Number(rest[1]); return [...z].filter(([, s]) => s >= lo && s <= hi).sort((a, b) => a[1] - b[1]).map(([m]) => m); }
      case 'LPUSH': { const l = live(key) ? kv.get(key) : []; for (const m of rest) l.unshift(String(m)); kv.set(key, l); return l.length; }
      case 'LTRIM': { const l = live(key) ? kv.get(key) : []; kv.set(key, l.slice(Number(rest[0]), Number(rest[1]) + 1)); return 'OK'; }
      case 'LRANGE': { const l = live(key) ? kv.get(key) : []; return l.slice(Number(rest[0]), Number(rest[1]) + 1); }
      default: throw new Error('fake redis: unsupported command ' + cmd);
    }
  }
  const { server, url } = await listen(async (req, res) => {
    const body = JSON.parse(await readBody(req) || 'null');
    if (req.headers.authorization !== 'Bearer test-redis-token') { res.writeHead(401); return res.end('{"error":"bad token"}'); }
    const one = (a) => { try { return { result: run(a) }; } catch (e) { return { error: e.message }; } };
    res.setHeader('content-type', 'application/json');
    if (req.url === '/pipeline') return res.end(JSON.stringify(body.map(one)));
    const r = one(body); if (r.error) res.statusCode = 400; res.end(JSON.stringify(r));
  });
  return {
    url, token: 'test-redis-token', reset, cmdCount,
    failNext: (cmd) => failures.push({ cmd: cmd.toUpperCase() }),
    set: (k, v) => kv.set(k, String(v)), get: (k) => (live(k) ? kv.get(k) : null),
    close: () => server.close(),
  };
}

// ---------------- fake Stripe ----------------
export async function fakeStripe() {
  let sessions = [], failNext = false;
  const { server, url } = await listen(async (req, res) => {
    const body = new URLSearchParams(await readBody(req)); res.setHeader('content-type', 'application/json');
    if (req.headers.authorization !== 'Bearer sk_test_fake') { res.writeHead(401); return res.end('{"error":{"message":"bad key"}}'); }
    let m;
    if (req.method === 'POST' && req.url === '/v1/checkout/sessions') {
      if (failNext) { failNext = false; res.writeHead(500); return res.end('{"error":{"message":"stripe is down"}}'); }
      const id = 'cs_test_' + (sessions.length + 1);
      const s = { id, params: Object.fromEntries(body), status: 'open', idempotencyKey: req.headers['idempotency-key'] };
      sessions.push(s); return res.end(JSON.stringify({ id, url: `https://checkout.stripe.test/c/pay/${id}` }));
    }
    if (req.method === 'POST' && (m = req.url.match(/^\/v1\/checkout\/sessions\/([^/]+)\/expire$/))) {
      const s = sessions.find(x => x.id === m[1]); if (!s) { res.writeHead(404); return res.end('{"error":{"message":"no such session"}}'); }
      s.status = 'expired'; return res.end(JSON.stringify({ id: s.id, status: 'expired' }));
    }
    res.writeHead(404); res.end('{"error":{"message":"unsupported"}}');
  });
  return { url, get sessions() { return sessions; }, reset: () => { sessions = []; failNext = false; }, failNextSession: () => { failNext = true; }, close: () => server.close() };
}

// Builds a webhook request exactly like Stripe does (signed with the webhook secret).
export function stripeEvent(type, session, secret, opts = {}) {
  const body = JSON.stringify({ id: 'evt_' + Math.random().toString(36).slice(2), type, data: { object: session } });
  const t = opts.t ?? Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', opts.signWith ?? secret).update(`${t}.${opts.signBody ?? body}`).digest('hex');
  return new Request('http://localhost/api/webhook', { method: 'POST', body, headers: opts.noHeader ? {} : { 'stripe-signature': `t=${t},v1=${sig}` } });
}

export const paidSession = (checkoutSession, orderId) => ({
  id: checkoutSession.id, client_reference_id: orderId, metadata: { order: orderId }, payment_status: 'paid', status: 'complete',
});
