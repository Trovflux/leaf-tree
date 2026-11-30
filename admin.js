// POST /api/admin  (header x-admin-key: your ADMIN_KEY)
//   {action:'check'}                  : is the key right?
//   {action:'hide',   n: 123}         : blank out leaf 123's name and message (the leaf stays on the tree)
//   {action:'unhide', n: 123}
//   {action:'problems'}               : list anything that needs a human (e.g. an order that needs a refund)
import { setHidden } from '../lib/store.js';
import { redis } from '../lib/redis.js';
import { json, adminOk } from '../lib/http.js';

export async function POST(request) {
  const auth = adminOk(request);
  if (!auth.ok) return json(auth.status, { error: auth.error });
  let body; try { body = await request.json(); } catch { return json(400, { error: 'Bad request' }); }
  try {
    if (body.action === 'check') return json(200, { ok: true });
    if (body.action === 'hide' || body.action === 'unhide') {
      const n = Number(body.n);
      if (!Number.isInteger(n) || n < 1) return json(400, { error: 'Bad leaf number' });
      const ok = await setHidden(n, body.action === 'hide');
      return ok ? json(200, { ok: true }) : json(404, { error: 'No such leaf' });
    }
    if (body.action === 'problems') {
      const list = (await redis('LRANGE', 'problems', 0, 49)) || [];
      return json(200, { problems: list.map(s => { try { return JSON.parse(s); } catch { return s; } }) });
    }
    return json(400, { error: 'Unknown action' });
  } catch (e) { console.error(e); return json(500, { error: 'Try again' }); }
}
