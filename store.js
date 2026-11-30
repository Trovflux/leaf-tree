// All the rules for the tree live here: who owns which spot, holding spots while someone pays,
// turning a paid order into leaves (exactly once), and hiding leaves.
//
// What is kept in Redis:
//   leaves      hash   leaf number -> {"n","slot","name","msg","color","order"}
//   leafcount   number how many leaf numbers have been handed out (the "n" in "leaf #n")
//   reserved    zset   spot number -> time the hold runs out (spots held while a buyer is on Stripe's page)
//   order:ID    json   a pending / paid order (name, message, colours, spots, Stripe session id)
//   ordern:ID   number the first leaf number given to that order (lets a retried webhook carry on safely)
//   hidden      set    leaf numbers whose text is hidden
//   problems    list   anything that went wrong that a human should look at
import { SLOTS, TOTAL, FOUNDERS } from './layout-data.js';
import { redis, pipeline } from './redis.js';

export { SLOTS, TOTAL, FOUNDERS };
export const FOUNDER_CAP = 3;                    // max leaves in one purchase while founding leaves are still being given out
export const HOLD_MS = 33 * 60 * 1000;           // spots are held a little longer than Stripe's 30 minute minimum checkout
const ORDER_TTL = 60 * 60 * 24 * 30;

// ---------- reading the tree ----------
function pairs(flat) {
  if (!flat) return [];
  if (Array.isArray(flat)) { const out = []; for (let i = 0; i + 1 < flat.length; i += 2) out.push([flat[i], flat[i + 1]]); return out; }
  return Object.entries(flat);
}

// Reading the tree costs 3 database calls. Pass tidy=true (only the checkout does) to also forget holds that ran out.
export async function getState(tidy = false) {
  const now = Date.now();
  if (tidy) await redis('ZREMRANGEBYSCORE', 'reserved', '-inf', now);
  const [flat, hiddenList, held] = await Promise.all([
    redis('HGETALL', 'leaves'), redis('SMEMBERS', 'hidden'), redis('ZRANGEBYSCORE', 'reserved', now, '+inf'),
  ]);
  const hidden = new Set((hiddenList || []).map(Number));
  const leaves = pairs(flat).map(([, v]) => { try { return JSON.parse(v); } catch { return null; } }).filter(Boolean)
    .sort((a, b) => a.n - b.n)
    .map(L => hidden.has(L.n)
      ? { n: L.n, slot: L.slot, name: '(hidden)', msg: '', color: L.color, hidden: true }
      : { n: L.n, slot: L.slot, name: L.name, msg: L.msg, color: L.color });
  return { leaves, reserved: (held || []).map(Number), raw: pairs(flat) };
}

export const usedSlots = (state) => new Set([...state.leaves.map(L => L.slot), ...state.reserved]);

// The cluster a buyer of `count` leaves gets: the first free spot, plus the free spots nearest to it.
// (The page runs the same rule, so what you paint in the preview is where the leaves go.)
export function freeCluster(used, count) {
  let seed = 0; while (seed < SLOTS.length && used.has(seed)) seed++;
  if (seed >= SLOTS.length) return [];
  const sx = SLOTS[seed][0], sy = SLOTS[seed][1], free = [];
  for (let i = 0; i < SLOTS.length; i++) if (!used.has(i)) free.push(i);
  const d = (i) => { const dx = SLOTS[i][0] - sx, dy = SLOTS[i][1] - sy; return Math.sqrt(dx * dx + dy * dy); };
  free.sort((a, b) => d(a) - d(b));
  return free.slice(0, count);
}

// ---------- orders ----------
export const getOrder = async (id) => { const v = await redis('GET', `order:${id}`); return v ? JSON.parse(v) : null; };
export const saveOrder = (o) => redis('SET', `order:${o.id}`, JSON.stringify(o), 'EX', ORDER_TTL);

// Hold spots for an order. Returns false (and holds nothing) if any spot was grabbed by someone else a moment ago.
export async function holdSlots(slots) {
  const until = Date.now() + HOLD_MS;
  const results = await pipeline(slots.map(s => ['ZADD', 'reserved', 'NX', until, s]));
  const added = slots.filter((_, i) => Number(results[i]) === 1);
  if (added.length !== slots.length) { if (added.length) await redis('ZREM', 'reserved', ...added); return false; }
  return true;
}
export const dropHold = (slots) => slots.length ? redis('ZREM', 'reserved', ...slots) : null;

// Give the spots back (buyer cancelled, or Stripe says the checkout expired). Safe to call twice.
export async function releaseOrder(orderId, status = 'canceled') {
  const order = await getOrder(orderId);
  if (!order || order.status !== 'pending') return false;
  await dropHold(order.slots);
  order.status = status; await saveOrder(order);
  return order;
}

export async function reportProblem(what, detail) {
  console.error('PROBLEM:', what, detail);
  try { await redis('LPUSH', 'problems', JSON.stringify({ at: new Date().toISOString(), what, ...detail })); await redis('LTRIM', 'problems', 0, 99); } catch { /* best effort */ }
}

// ---------- turning a paid order into leaves ----------
// Safe to run more than once for the same order: Stripe sometimes sends the same webhook twice, and if
// this crashes half way Stripe will retry it. A lock stops two copies running at once, and the first leaf
// number is remembered so a retry fills in the same leaves instead of making new ones.
export async function fulfil(orderId, sessionId) {
  const order = await getOrder(orderId);
  if (!order || (order.sessionId && sessionId && order.sessionId !== sessionId)) return 'ignored';
  if (order.status === 'paid') return 'done';

  const got = await redis('SET', `lock:${orderId}`, '1', 'NX', 'EX', 60);
  if (got !== 'OK') return 'busy';
  try {
    const again = await getOrder(orderId);
    if (again.status === 'paid') return 'done';

    let nStart = await redis('GET', `ordern:${orderId}`);
    if (nStart == null) {
      const end = Number(await redis('INCRBY', 'leafcount', order.qty));
      nStart = end - order.qty + 1;
      await redis('SET', `ordern:${orderId}`, nStart, 'EX', ORDER_TTL);
    } else nStart = Number(nStart);

    if (nStart + order.qty - 1 > TOTAL) {   // should be impossible because spots are held, but never lose someone's money quietly
      await reportProblem('Order paid but the tree has no room: refund it', { orderId, sessionId, qty: order.qty, nStart });
      order.status = 'needs_refund'; await saveOrder(order); await dropHold(order.slots);
      return 'done';
    }

    // Normally the spots held for this order are used. If somehow another order took one, move to free ones.
    let slots = order.slots;
    const state = await getState();
    const takenByOthers = new Set(state.raw.map(([, v]) => JSON.parse(v)).filter(L => L.order !== orderId).map(L => L.slot));
    if (slots.some(s => takenByOthers.has(s))) {
      const used = usedSlots(state); slots.forEach(s => used.delete(s)); takenByOthers.forEach(s => used.add(s));
      slots = freeCluster(used, order.qty);
      await reportProblem('A held spot was taken by another order; used nearby spots instead', { orderId });
    }

    const args = [];
    for (let i = 0; i < order.qty; i++) {
      const n = nStart + i;
      args.push(String(n), JSON.stringify({ n, slot: slots[i], name: order.name, msg: order.msg, color: order.colors[i], order: orderId }));
    }
    await redis('HSET', 'leaves', ...args);           // idempotent: a retry writes exactly the same fields
    await dropHold(order.slots);                      // spots are now owned (in "leaves"), so release the hold
    order.status = 'paid'; order.nStart = nStart; order.slots = slots; order.paidAt = Date.now();
    await saveOrder(order);
    return 'done';
  } finally {
    await redis('DEL', `lock:${orderId}`).catch(() => {});
  }
}

// ---------- hiding ----------
export async function setHidden(n, hide) {
  const exists = await redis('HEXISTS', 'leaves', n);
  if (!Number(exists)) return false;
  await redis(hide ? 'SADD' : 'SREM', 'hidden', n);
  return true;
}

// ---------- gentle rate limit (per visitor address) ----------
export async function allow(key, limit, windowSec) {
  const k = `rl:${key}`;
  const c = Number(await redis('INCR', k));
  if (c === 1) await redis('EXPIRE', k, windowSec);
  return c <= limit;
}
