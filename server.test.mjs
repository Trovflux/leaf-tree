import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fakeRedis, fakeStripe, stripeEvent, paidSession } from './fakes.mjs';
import { computeSlots } from '../scripts/bake.mjs';

const WH = 'whsec_test_secret';
let R, S, checkout, webhook, leavesApi, orderApi, orderPost, adminApi, store, sanitize, stripeLib;

before(async () => {
  R = await fakeRedis(); S = await fakeStripe();
  Object.assign(process.env, {
    REDIS_REST_URL: R.url, REDIS_REST_TOKEN: R.token, STRIPE_API_BASE: S.url, STRIPE_SECRET_KEY: 'sk_test_fake',
    STRIPE_WEBHOOK_SECRET: WH, STRIPE_PRICE_ID: 'price_test', ADMIN_KEY: 'a-long-admin-key-123', SITE_URL: 'https://leaves.example',
  });
  ({ POST: checkout } = await import('../api/checkout.js'));
  ({ POST: webhook } = await import('../api/webhook.js'));
  ({ GET: leavesApi } = await import('../api/leaves.js'));
  ({ GET: orderApi, POST: orderPost } = await import('../api/order.js'));
  ({ POST: adminApi } = await import('../api/admin.js'));
  store = await import('../lib/store.js'); sanitize = await import('../lib/sanitize.js'); stripeLib = await import('../lib/stripe.js');
});
after(() => { R.close(); S.close(); });
beforeEach(() => { R.reset(); S.reset(); });

// ---- helpers: act like the page does ----
let ipCounter = 0;
const post = (url, body, headers = {}) => new Request('http://localhost' + url, { method: 'POST', body: JSON.stringify(body), headers: { 'x-forwarded-for': '10.0.0.' + (++ipCounter), ...headers } });
async function tree() { return (await (await leavesApi()).json()); }
async function expectedCluster(qty) { const t = await tree(); return store.freeCluster(new Set([...t.leaves.map(l => l.slot), ...t.reserved]), qty); }
async function buy(qty, extra = {}) {
  const colors = extra.colors || Array.from({ length: qty }, (_, i) => '#' + (0x100000 + i * 4099).toString(16).slice(-6).padStart(6, '0'));
  const slots = extra.slots || await expectedCluster(qty);
  const res = await checkout(post('/api/checkout', { qty, colors, slots, name: 'Harry', msg: 'hello', ...extra.fields }));
  return { res, body: await res.json(), colors, slots };
}
async function pay(orderId, opts) { // Stripe tells us the customer paid
  const sess = S.sessions.find(s => s.params.client_reference_id === orderId);
  return webhook(stripeEvent('checkout.session.completed', paidSession(sess, orderId), WH, opts));
}
async function buyAndPay(qty, extra) { const b = await buy(qty, extra); assert.equal(b.res.status, 200, JSON.stringify(b.body)); const w = await pay(b.body.order); assert.equal(w.status, 200); return b; }

describe('page and server agree on the tree layout', () => {
  test('lib/layout-data.js is up to date with public/index.html (run `npm run bake` if this fails)', async () => {
    const fresh = computeSlots(readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'));
    const baked = await import('../lib/layout-data.js');
    assert.equal(baked.SLOTS.length, fresh.slots.length);
    assert.deepEqual(baked.SLOTS, fresh.slots);
    assert.equal(baked.TOTAL, fresh.total); assert.equal(baked.FOUNDERS, fresh.founders);
  });
  test('1000 spots, none closer than the minimum gap', async () => {
    const { SLOTS } = store; assert.equal(SLOTS.length, 1000);
    let min = Infinity; for (let i = 0; i < SLOTS.length; i++) for (let j = i + 1; j < SLOTS.length; j++) min = Math.min(min, Math.hypot(SLOTS[i][0] - SLOTS[j][0], SLOTS[i][1] - SLOTS[j][1]));
    assert.ok(min >= 13.99, 'closest pair is ' + min);
  });
});

describe('cleaning what strangers type', () => {
  const c = (s, n = 60) => sanitize.clean(s, n);
  test('links, emails and sneaky links are removed', () => {
    for (const bad of ['visit http://evil.com now', 'go to www.scam.io/win', 'mail me a@b.com', 'try bit.ly/abc', 'shop.co/deal', 'evil [dot] com', 'EVIL.COM', 'ｅｖｉｌ.ｃｏｍ'])
      assert.ok(!/evil|scam|a@b|bit\.ly|shop\.co|\.com|\.io/i.test(c(bad)), bad + ' -> ' + c(bad));
    assert.equal(c('visit http://evil.com now'), 'visit now');
  });
  test('normal text, names with dots and emoji survive', () => {
    assert.equal(c('Mia 🌳'), 'Mia 🌳'); assert.equal(c('J. R. R.'), 'J. R. R.'); assert.equal(c('Grow, tree, grow!'), 'Grow, tree, grow!');
    assert.equal(c("it's 3.5 out of 5"), "it's 3.5 out of 5");
  });
  test('invisible and control characters are removed, length is cut by characters', () => {
    assert.equal(c('a​b‮c\u0000d'), 'a b c d'); assert.equal(Array.from(c('🌳'.repeat(100), 24)).length, 24);
  });
  test('empty name becomes Anonymous; non-strings are safe', () => {
    assert.equal(sanitize.cleanName('   '), 'Anonymous'); assert.equal(sanitize.cleanName(null), 'Anonymous'); assert.equal(sanitize.cleanMessage(undefined), '');
    assert.equal(sanitize.cleanName({ a: 1 }).length > 0, true);
  });
});

describe('Stripe webhook signature', () => {
  const body = '{"a":1}';
  test('valid, wrong secret, tampered body, stale, missing', async () => {
    const { createHmac } = await import('node:crypto');
    const now = 1_800_000_000, h = (b, s, t) => `t=${t},v1=${createHmac('sha256', s).update(`${t}.${b}`).digest('hex')}`;
    assert.equal(stripeLib.verifyWebhook(body, h(body, WH, now), WH, now), true);
    assert.equal(stripeLib.verifyWebhook(body, h(body, 'whsec_other', now), WH, now), false);
    assert.equal(stripeLib.verifyWebhook('{"a":2}', h(body, WH, now), WH, now), false);
    assert.equal(stripeLib.verifyWebhook(body, h(body, WH, now - 301), WH, now), false);
    assert.equal(stripeLib.verifyWebhook(body, h(body, WH, now - 299), WH, now), true);
    assert.equal(stripeLib.verifyWebhook(body, '', WH, now), false);
    assert.equal(stripeLib.verifyWebhook(body, h(body, WH, now), '', now), false);
    assert.equal(stripeLib.verifyWebhook(body, `t=${now},v1=abc`, WH, now), false);
    const two = `t=${now},v1=deadbeef,v1=${createHmac('sha256', WH).update(`${now}.${body}`).digest('hex')}`;
    assert.equal(stripeLib.verifyWebhook(body, two, WH, now), true, 'any one matching v1 signature is enough');
  });
  test('the webhook endpoint rejects unsigned / wrongly signed requests and creates nothing', async () => {
    const b = await buy(2); assert.equal(b.res.status, 200);
    const sess = S.sessions[0], ev = paidSession(sess, b.body.order);
    assert.equal((await webhook(stripeEvent('checkout.session.completed', ev, WH, { noHeader: true }))).status, 400);
    assert.equal((await webhook(stripeEvent('checkout.session.completed', ev, WH, { signWith: 'whsec_attacker' }))).status, 400);
    assert.equal((await webhook(stripeEvent('checkout.session.completed', ev, WH, { t: Math.floor(Date.now() / 1000) - 3600 }))).status, 400);
    assert.equal((await tree()).leaves.length, 0);
  });
});

describe('buying leaves', () => {
  test('one leaf: checkout -> pay -> the leaf is on the tree with the right text and colour', async () => {
    const b = await buy(1, { colors: ['#ff0000'] }); assert.equal(b.res.status, 200);
    assert.match(b.body.url, /^https:\/\/checkout\.stripe\.test\//);
    const p = S.sessions[0].params;                                   // what we asked Stripe for
    assert.equal(p.mode, 'payment'); assert.equal(p['line_items[0][price]'], 'price_test'); assert.equal(p['line_items[0][quantity]'], '1');
    assert.equal(p.success_url, `https://leaves.example/?paid=${b.body.order}`); assert.equal(p.cancel_url, `https://leaves.example/?canceled=${b.body.order}`);
    assert.equal(p.client_reference_id, b.body.order);
    assert.ok(Number(p.expires_at) - Date.now() / 1000 > 30 * 60, 'Stripe needs at least 30 minutes');
    assert.equal((await tree()).leaves.length, 0, 'not on the tree until it is paid');
    assert.equal((await (await orderApi(new Request('http://x/api/order?id=' + b.body.order))).json()).status, 'pending');
    assert.equal((await pay(b.body.order)).status, 200);
    const t = await tree();
    assert.equal(t.leaves.length, 1); assert.deepEqual(t.leaves[0], { n: 1, slot: b.slots[0], name: 'Harry', msg: 'hello', color: '#ff0000' });
    assert.deepEqual(t.reserved, [], 'the hold is released once the leaf is owned');
    const st = await (await orderApi(new Request('http://x/api/order?id=' + b.body.order))).json(); assert.deepEqual(st, { status: 'paid', qty: 1, nStart: 1 });
  });
  test('bulk buy keeps each painted colour on its own spot, numbered in a row', async () => {
    const colors = ['#111111', '#222222', '#333333']; const b = await buyAndPay(3, { colors });
    const t = await tree(); assert.deepEqual(t.leaves.map(l => [l.n, l.slot, l.color]), [[1, b.slots[0], '#111111'], [2, b.slots[1], '#222222'], [3, b.slots[2], '#333333']]);
    const b2 = await buyAndPay(2); const t2 = await tree(); assert.deepEqual(t2.leaves.map(l => l.n), [1, 2, 3, 4, 5]);
    assert.equal(new Set(t2.leaves.map(l => l.slot)).size, 5, 'no two leaves share a spot'); assert.ok(b2.slots.every(s => !b.slots.includes(s)));
  });
  test('Stripe sending the same "paid" message twice does not make double leaves', async () => {
    const b = await buy(3); await pay(b.body.order); await pay(b.body.order); await pay(b.body.order);
    const t = await tree(); assert.equal(t.leaves.length, 3); assert.equal(R.get('leafcount'), '3');
  });
  test('two copies of the same paid message at the same instant still make one set of leaves', async () => {
    const b = await buy(3); const rs = await Promise.all([pay(b.body.order), pay(b.body.order)]);
    assert.ok(rs.every(r => r.status === 200 || r.status === 503), 'one wins, the other is told to retry: ' + rs.map(r => r.status));
    if (rs.some(r => r.status === 503)) assert.equal((await pay(b.body.order)).status, 200);
    assert.equal((await tree()).leaves.length, 3); assert.equal(R.get('leafcount'), '3');
  });
  test('a crash half way through fulfilment is repaired by the retry, with no gaps or duplicates', async () => {
    await buyAndPay(2);                                              // leaves 1-2
    const b = await buy(3); R.failNext('HSET');                      // the write of leaves 3-5 fails
    assert.equal((await pay(b.body.order)).status, 500, 'Stripe is told to retry');
    assert.equal((await tree()).leaves.length, 2);
    assert.equal((await pay(b.body.order)).status, 200);             // the retry
    const t = await tree(); assert.deepEqual(t.leaves.map(l => l.n), [1, 2, 3, 4, 5]); assert.equal(R.get('leafcount'), '5');
  });
  test('a payment for something that is not a leaf order, or an unknown order, is ignored politely', async () => {
    const r1 = await webhook(stripeEvent('checkout.session.completed', { id: 'cs_x', payment_status: 'paid', metadata: {} }, WH)); assert.equal(r1.status, 200);
    const r2 = await webhook(stripeEvent('checkout.session.completed', { id: 'cs_x', client_reference_id: 'f'.repeat(24), payment_status: 'paid' }, WH)); assert.equal(r2.status, 200);
    const r3 = await webhook(stripeEvent('invoice.paid', { id: 'in_1' }, WH)); assert.equal(r3.status, 200);
    assert.equal((await tree()).leaves.length, 0);
  });
  test('an unpaid checkout never becomes leaves; a paid-looking message for a different session is ignored', async () => {
    const b = await buy(2); const sess = S.sessions[0];
    await webhook(stripeEvent('checkout.session.completed', { ...paidSession(sess, b.body.order), payment_status: 'unpaid' }, WH));
    await webhook(stripeEvent('checkout.session.completed', { ...paidSession(sess, b.body.order), id: 'cs_someone_elses' }, WH));
    assert.equal((await tree()).leaves.length, 0);
  });
  test('name and message are cleaned before they are saved, and colours are lower-cased', async () => {
    const b = await buyAndPay(1, { colors: ['#AABBCC'], fields: { name: '  http://x.com  Bob ', msg: 'buy at evil.com ' + 'z'.repeat(100) } });
    const l = (await tree()).leaves[0]; assert.equal(l.name, 'Bob'); assert.ok(l.msg.length <= 60 && !/evil/.test(l.msg)); assert.equal(l.color, '#aabbcc');
  });
});

describe('rules at checkout', () => {
  test('founding phase: at most 3 per purchase until 50 spots are taken, then no limit', async () => {
    assert.equal((await buy(4)).res.status, 400);
    assert.equal((await buy(3)).res.status, 200);
    R.reset(); R.set('x', 1);
    for (let i = 0; i < 17; i++) await buyAndPay(3);                  // 51 leaves
    const big = await buy(120); assert.equal(big.res.status, 200, JSON.stringify(big.body));
  });
  test('a stale picture is refused with a clear message instead of putting leaves in the wrong place', async () => {
    const mine = await expectedCluster(3); await buyAndPay(2);        // someone else buys first
    const r = await buy(3, { slots: mine }); assert.equal(r.res.status, 409); assert.equal(r.body.refresh, true);
    assert.equal(S.sessions.length, 1, 'no Stripe checkout was created for the stale order');
  });
  test('two people buying at the same moment: one gets the spots, the other is asked to refresh', async () => {
    const slots = await expectedCluster(3), colors = ['#111111', '#222222', '#333333'];
    const rs = await Promise.all([1, 2].map(() => checkout(post('/api/checkout', { qty: 3, colors, slots, name: 'x', msg: '' }))));
    const statuses = rs.map(r => r.status).sort(); assert.deepEqual(statuses, [200, 409]);
    assert.equal(S.sessions.length, 1);
  });
  test('held spots are not offered to the next buyer, and come back if the checkout expires or is cancelled', async () => {
    const a = await buy(3); assert.equal(a.res.status, 200);
    assert.equal((await tree()).reserved.length, 3);
    const b = await buy(3); assert.equal(b.res.status, 200); assert.ok(b.slots.every(s => !a.slots.includes(s)));
    await webhook(stripeEvent('checkout.session.expired', { id: S.sessions[0].id, client_reference_id: a.body.order }, WH));
    assert.deepEqual((await tree()).reserved.sort(), [...b.slots].sort());
    const cancel = await orderPost(post('/api/order', { id: b.body.order, action: 'cancel' })); assert.equal((await cancel.json()).released, true);
    assert.deepEqual((await tree()).reserved, []); assert.equal(S.sessions[1].status, 'expired', 'the Stripe page is closed so it cannot be paid later');
    const c = await buy(3); assert.deepEqual(c.slots, a.slots, 'the freed spots are handed out again');
  });
  test('holds run out by themselves (someone who never pays does not block spots forever)', async () => {
    const a = await buy(3); assert.equal((await tree()).reserved.length, 3);
    const realNow = Date.now; Date.now = () => realNow() + 40 * 60 * 1000;
    try { assert.deepEqual((await tree()).reserved, []); } finally { Date.now = realNow; }
  });
  test('late payment after the checkout was cancelled/expired still gives the leaves (money was taken)', async () => {
    const a = await buy(2); await webhook(stripeEvent('checkout.session.expired', { id: S.sessions[0].id, client_reference_id: a.body.order }, WH));
    await buy(2);                                                       // someone else gets nearby spots meanwhile
    assert.equal((await pay(a.body.order)).status, 200);
    const t = await tree(); assert.equal(t.leaves.length, 2); assert.equal(new Set(t.leaves.map(l => l.slot)).size, 2);
  });
  test('bad input is rejected', async () => {
    const slots = await expectedCluster(2);
    for (const bad of [{ qty: 0 }, { qty: 1.5 }, { qty: 'a' }, { qty: 2, colors: ['#fff', '#000'] }, { qty: 2, colors: ['red', 'blue'] }, { qty: 2, colors: ['#111111'] }, { qty: 2, slots: [1] }, { qty: 2, slots: ['a', 'b'] }, { qty: 5000 }]) {
      const r = await checkout(post('/api/checkout', { qty: 2, colors: ['#111111', '#222222'], slots, name: 'n', msg: '', ...bad })); assert.equal(r.status, 400, JSON.stringify(bad));
    }
    assert.equal((await checkout(new Request('http://x/api/checkout', { method: 'POST', body: 'not json' }))).status, 400);
    assert.equal(S.sessions.length, 0);
  });
  test('if Stripe is down the buyer gets an error and nothing stays held', async () => {
    S.failNextSession(); const b = await buy(2); assert.equal(b.res.status, 502);
    assert.deepEqual((await tree()).reserved, []); assert.equal((await buy(2)).res.status, 200);
  });
  test('rate limit: the 11th checkout from one address in 10 minutes is refused', async () => {
    const slots = await expectedCluster(1); let last;
    for (let i = 0; i < 11; i++) last = await checkout(post('/api/checkout', { qty: 1, colors: ['#111111'], slots, name: 'x', msg: '' }, { 'x-forwarded-for': '9.9.9.9' }));
    assert.equal(last.status, 429);
  });
  test('without payment settings the server says so instead of crashing', async () => {
    const k = process.env.STRIPE_PRICE_ID; delete process.env.STRIPE_PRICE_ID;
    try { assert.equal((await buy(1)).res.status, 503); } finally { process.env.STRIPE_PRICE_ID = k; }
  });
  test('a full tree: the last spots sell, then "the tree is full"', async () => {
    for (let i = 0; i < 17; i++) await buyAndPay(3);              // get past the 50 founding leaves (limit of 3 each)
    const left = store.TOTAL - 51; await buyAndPay(left);
    assert.equal((await tree()).leaves.length, 1000);
    assert.equal(new Set((await tree()).leaves.map(l => l.slot)).size, 1000);
    const r = await buy(1, { slots: [0] }); assert.equal(r.res.status, 409); assert.match(r.body.error, /full/i);
  });
  test('safety net: a paid order that somehow has no room is flagged for refund, not silently lost', async () => {
    const b = await buy(2); R.set('leafcount', 999);                   // pretend the counter is nearly full
    assert.equal((await pay(b.body.order)).status, 200);
    assert.equal((await tree()).leaves.length, 0);
    const r = await adminApi(post('/api/admin', { action: 'problems' }, { 'x-admin-key': process.env.ADMIN_KEY })); const p = (await r.json()).problems;
    assert.ok(p.length === 1 && /refund/i.test(p[0].what) && p[0].orderId === b.body.order);
  });
});

describe('hiding a leaf (admin)', () => {
  const admin = (body, key = process.env.ADMIN_KEY) => adminApi(post('/api/admin', body, key === null ? {} : { 'x-admin-key': key }));
  test('wrong or missing key is refused; right key works; admin is off if the key is too short', async () => {
    assert.equal((await admin({ action: 'check' }, 'nope')).status, 401); assert.equal((await admin({ action: 'check' }, null)).status, 401);
    assert.equal((await admin({ action: 'check' })).status, 200);
    const k = process.env.ADMIN_KEY; process.env.ADMIN_KEY = 'short';
    try { assert.equal((await admin({ action: 'check' }, 'short')).status, 503); } finally { process.env.ADMIN_KEY = k; }
  });
  test('hide blanks the name and message but keeps the leaf; unhide brings them back', async () => {
    await buyAndPay(1, { colors: ['#123456'], fields: { name: 'Rude Person', msg: 'bad words' } });
    assert.equal((await admin({ action: 'hide', n: 1 })).status, 200);
    let l = (await tree()).leaves[0]; assert.deepEqual(l, { n: 1, slot: l.slot, name: '(hidden)', msg: '', color: '#123456', hidden: true });
    assert.ok(!JSON.stringify(await tree()).includes('Rude'), 'the hidden text is not in the public data at all');
    assert.equal((await admin({ action: 'unhide', n: 1 })).status, 200);
    l = (await tree()).leaves[0]; assert.equal(l.name, 'Rude Person'); assert.equal(l.hidden, undefined);
    assert.equal((await admin({ action: 'hide', n: 99 })).status, 404); assert.equal((await admin({ action: 'hide', n: 'x' })).status, 400);
  });
});

describe('order status endpoint', () => {
  test('rejects junk ids and unknown orders', async () => {
    assert.equal((await orderApi(new Request('http://x/api/order?id=../../etc'))).status, 400);
    assert.equal((await orderApi(new Request('http://x/api/order?id=' + 'a'.repeat(24)))).status, 404);
    assert.equal((await orderPost(post('/api/order', { id: 'zzz', action: 'cancel' }))).status, 400);
  });
  test('cancelling a paid order does nothing', async () => {
    const b = await buyAndPay(1); const r = await orderPost(post('/api/order', { id: b.body.order, action: 'cancel' }));
    assert.equal((await r.json()).released, false); assert.equal((await tree()).leaves.length, 1);
  });
});
