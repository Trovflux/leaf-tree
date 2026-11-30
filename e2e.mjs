// End-to-end check in a real browser: the real page + the real server code + a pretend Stripe and database.
// Run with:  node test/e2e.mjs   (needs Playwright, which is installed in this workspace)
import http from 'node:http';
import { readFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, extname } from 'node:path';
import { createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
import { fakeRedis, fakeStripe } from './fakes.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = process.env.SHOTS || join(root, 'test', 'shots'); mkdirSync(OUT, { recursive: true });
const WH = 'whsec_e2e';

const R = await fakeRedis(), S = await fakeStripe();
Object.assign(process.env, { REDIS_REST_URL: R.url, REDIS_REST_TOKEN: R.token, STRIPE_API_BASE: S.url, STRIPE_SECRET_KEY: 'sk_test_fake',
  STRIPE_WEBHOOK_SECRET: WH, STRIPE_PRICE_ID: 'price_e2e', ADMIN_KEY: 'e2e-admin-key-123' });

// ---- a tiny stand-in for Vercel: serves public/ and runs api/*.js ----
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };
let failLeaves = false;
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (u.pathname.startsWith('/api/')) {
    const name = u.pathname.slice(5).replace(/[^a-z]/g, '');
    if (name === 'leaves' && failLeaves) { res.writeHead(500); return res.end('{}'); }
    const mod = await import(pathToFileURL(join(root, 'api', name + '.js')).href).catch(() => null);
    const fn = mod && mod[req.method]; if (!fn) { res.writeHead(404); return res.end('no such endpoint'); }
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const r = await fn(new Request('http://' + req.headers.host + req.url, { method: req.method, headers: req.headers, body }));
    res.writeHead(r.status, Object.fromEntries(r.headers)); return res.end(Buffer.from(await r.arrayBuffer()));
  }
  try { const f = join(root, 'public', u.pathname === '/' ? 'index.html' : u.pathname); res.writeHead(200, { 'content-type': MIME[extname(f)] || 'text/plain' }); res.end(readFileSync(f)); }
  catch { res.writeHead(404); res.end('not found'); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const SITE = `http://127.0.0.1:${server.address().port}`;
process.env.SITE_URL = SITE;

async function sendWebhook(type, session) {   // exactly what Stripe would do
  const body = JSON.stringify({ id: 'evt_' + Math.random(), type, data: { object: session } }), t = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', WH).update(`${t}.${body}`).digest('hex');
  return fetch(SITE + '/api/webhook', { method: 'POST', body, headers: { 'stripe-signature': `t=${t},v1=${sig}` } });
}
const orderOf = (sess) => sess.params.client_reference_id;
const paid = (sess) => ({ id: sess.id, client_reference_id: orderOf(sess), metadata: { order: orderOf(sess) }, payment_status: 'paid' });

const browser = await chromium.launch();
const problems = [];
async function newPage(opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 }, ...opts });
  const page = await ctx.newPage();
  page.on('pageerror', e => problems.push('PAGE ERROR: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push('CONSOLE: ' + m.text()); });
  await page.route('https://checkout.stripe.test/**', r => r.fulfill({ body: '<h1>pretend Stripe</h1>', contentType: 'text/html' }));
  return page;
}
const text = (page, sel) => page.locator(sel).innerText();
const leafCount = (page) => page.evaluate(() => leaves.length);
const results = []; const check = (name, fn) => fn().then(() => { results.push('ok   ' + name); }, (e) => { results.push('FAIL ' + name + '\n       ' + (e.message || e).split('\n').slice(0, 4).join('\n       ')); });

async function paint(page, color) {   // paint every dot in the preview with one colour via the real "Fill all" button
  await page.evaluate((c) => { document.getElementById('pick').value = c; document.getElementById('pick').dispatchEvent(new Event('input')); }, color);
  await page.click('#fillall');
}

// =============== 1. empty tree loads =================
const A = await newPage();
await check('empty tree loads from the server, no TEST DATA badge', async () => {
  await A.goto(SITE); await A.waitForFunction(() => /0 of 1,000/.test(document.getElementById('count').textContent));
  assert.equal(await A.locator('#test').isVisible(), false); assert.equal(await leafCount(A), 0);
  await A.screenshot({ path: join(OUT, '1-empty.png') });
});

// =============== 2. full purchase =================
let order1;
await check('buy 3 leaves: paint two colours, pay -> sent to Stripe with the right order', async () => {
  await A.click('#buy'); await A.waitForSelector('#modal.show');
  assert.equal(await text(A, '#go'), 'Pay $3 →');                                  // the default of 5 is clamped to the founding cap of 3
  assert.match(await A.locator('#qtyHint').innerText(), /limited to 3/);
  await A.fill('#qtyNum', '3'); await A.dispatchEvent('#qtyNum', 'change');
  assert.equal(await text(A, '#go'), 'Pay $3 →'); assert.equal(await A.evaluate(() => cluster.length), 3);
  await paint(A, '#2a9d8f');
  const pos = await A.evaluate(() => { const r = pv.getBoundingClientRect(); return { x: r.left + pts[0].x * r.width / 260, y: r.top + pts[0].y * r.height / 260 }; });
  await A.evaluate(() => { document.getElementById('pick').value = '#e63946'; document.getElementById('pick').dispatchEvent(new Event('input')); });
  await A.mouse.click(pos.x, pos.y);                                                // paint the first dot red by tapping it
  await A.fill('#nm', 'Harry'); await A.fill('#ms', 'my first leaf http://spam.com');
  await A.screenshot({ path: join(OUT, '2-buy-window.png') });
  const [nav] = await Promise.all([A.waitForURL(/checkout\.stripe\.test/), A.click('#go')]);
  assert.equal(S.sessions.length, 1); const s = S.sessions[0];
  assert.equal(s.params['line_items[0][quantity]'], '3'); assert.equal(s.params['line_items[0][price]'], 'price_e2e');
  order1 = orderOf(s); assert.equal(s.params.success_url, `${SITE}/?paid=${order1}`);
});
await check('before payment is confirmed nothing is on the tree', async () => {
  const B = await newPage(); await B.goto(SITE); await B.waitForFunction(() => /0 of 1,000/.test(document.getElementById('count').textContent));
  assert.equal(await B.evaluate(() => reservedSlots.size), 3, 'the 3 spots show as held'); await B.context().close();
});
await check('Stripe says paid -> buyer lands back on the site -> sees leaves, card opens on leaf #1', async () => {
  assert.equal((await sendWebhook('checkout.session.completed', paid(S.sessions[0]))).status, 200);
  await A.goto(`${SITE}/?paid=${order1}`);
  await A.waitForSelector('#card.show', { timeout: 15000 });
  assert.match(await text(A, '#toast'), /3 leaves are on the tree/);
  assert.equal(await text(A, '#card .name'), 'Harry'); assert.equal(await text(A, '#card .msg'), 'my first leaf');   // link stripped
  assert.match(await text(A, '#card .num'), /Leaf #1 of 1000/); assert.match(await text(A, '#card .badge'), /Founding/);
  assert.match(await text(A, '#count'), /^3 of 1,000/); assert.equal(await A.evaluate(() => location.search), '');
  assert.equal(await A.evaluate(() => location.hash), '#leaf=1');
  const colors = await A.evaluate(() => leaves.map(l => l.color)); assert.deepEqual(colors, ['#e63946', '#2a9d8f', '#2a9d8f']);
  await A.waitForTimeout(1200); await A.screenshot({ path: join(OUT, '3-after-payment.png') });
});
await check('a visitor opening the shared leaf link lands on that leaf', async () => {
  const B = await newPage(); await B.goto(`${SITE}/#leaf=2`); await B.waitForSelector('#card.show', { timeout: 15000 });
  assert.match(await text(B, '#card .num'), /Leaf #2 of 1000/); await B.context().close();
});

// =============== 3. cancel =================
await check('start paying, press back on Stripe: no charge, spots are released', async () => {
  await A.goto(SITE); await A.waitForFunction(() => leaves.length === 3);
  await A.click('#buy'); await A.fill('#qtyNum', '2'); await A.dispatchEvent('#qtyNum', 'change');
  await Promise.all([A.waitForURL(/checkout\.stripe\.test/), A.click('#go')]);
  const sess = S.sessions[1], id = orderOf(sess);
  const peek = await newPage(); await peek.goto(SITE); await peek.waitForFunction(() => leaves.length === 3);
  assert.equal(await peek.evaluate(() => reservedSlots.size), 2);
  await A.goto(`${SITE}/?canceled=${id}`); await A.waitForFunction(() => /not been charged/.test(document.getElementById('toast').textContent));
  await peek.reload(); await peek.waitForFunction(() => leaves.length === 3); assert.equal(await peek.evaluate(() => reservedSlots.size), 0);
  assert.equal(S.sessions[1].status, 'expired'); await peek.context().close();
});

// =============== 4. stale picture =================
await check('someone else buys first: the 2nd buyer gets a clear message and a refreshed picture', async () => {
  const slow = await newPage(), fast = await newPage();
  await slow.goto(SITE); await slow.waitForFunction(() => leaves.length === 3);
  await slow.click('#buy'); await slow.fill('#qtyNum', '3'); await slow.dispatchEvent('#qtyNum', 'change');
  const before = await slow.evaluate(() => cluster.slice());
  // the fast buyer takes the same spots and pays
  await fast.goto(SITE); await fast.waitForFunction(() => leaves.length === 3);
  await fast.click('#buy'); await fast.fill('#qtyNum', '3'); await fast.dispatchEvent('#qtyNum', 'change');
  await Promise.all([fast.waitForURL(/checkout\.stripe\.test/), fast.click('#go')]);
  const fsess = S.sessions[S.sessions.length - 1]; await sendWebhook('checkout.session.completed', paid(fsess));
  // the slow buyer (who never reloaded) now presses Pay
  const sessionsBefore = S.sessions.length;
  await slow.evaluate(() => { reservedSlots = new Set(); });            // make sure its picture really is the old one
  await slow.click('#go'); await slow.waitForFunction(() => document.getElementById('err').textContent.length > 0);
  assert.match(await text(slow, '#err'), /refreshed|took those spots/); assert.equal(S.sessions.length, sessionsBefore, 'no payment page was opened');
  await slow.waitForFunction((b) => cluster.length === b.length && cluster.every(s => !b.includes(s)), before, { timeout: 10000 });   // the picture refreshes by itself
  const after = await slow.evaluate(() => cluster.slice()); assert.notDeepEqual(after, before);
  assert.equal(await slow.evaluate(() => document.getElementById('go').disabled), false);
  await slow.screenshot({ path: join(OUT, '4-stale.png') });
  await slow.context().close(); await fast.context().close();
});

// =============== 5. admin hide =================
await check('admin: #admin + key, tap a leaf, hide it -> everyone sees (hidden); unhide restores', async () => {
  const adm = await newPage(); adm.on('dialog', d => d.accept(d.type() === 'prompt' ? process.env.ADMIN_KEY : undefined));
  await adm.goto(`${SITE}/#admin`); await adm.waitForFunction(() => /Admin mode is on/.test(document.getElementById('toast').textContent));
  const xy = await adm.evaluate(() => { const p = slots[leaves[0].slot]; return [p.x * v.s + v.x, p.y * v.s + v.y]; });
  await adm.evaluate(() => { v.s = 6; const p = slots[leaves[0].slot]; v.x = innerWidth / 2 - p.x * 6; v.y = innerHeight / 2 - p.y * 6; draw(); });
  await adm.mouse.click(500, 400); await adm.waitForSelector('#card.show');
  assert.equal(await text(adm, '#card .name'), 'Harry'); assert.equal(await adm.locator('#hide').isVisible(), true);
  await adm.click('#hide'); await adm.waitForFunction(() => document.querySelector('#card .name').textContent === '(hidden)');
  const pub = await newPage(); await pub.goto(SITE); await pub.waitForFunction(() => leaves.length >= 3);
  assert.equal(await pub.evaluate(() => leaves[0].name), '(hidden)'); assert.equal(await pub.locator('#hide').isVisible(), false, 'normal visitors never see the hide button');
  await adm.click('#hide'); await adm.waitForFunction(() => document.querySelector('#card .name').textContent === 'Harry');
  await pub.context().close(); await adm.context().close();
});
await check('a wrong admin key does not switch admin mode on', async () => {
  const bad = await newPage(); bad.on('dialog', d => d.accept('wrong-key-wrong-key'));
  await bad.goto(`${SITE}/#admin`); await bad.waitForFunction(() => /did not work/.test(document.getElementById('toast').textContent));
  assert.equal(await bad.evaluate(() => adminMode), false); await bad.context().close();
});

// =============== 6. server problems =================
await check('if the server is down the page says so and recovers by itself', async () => {
  const P = await newPage(); failLeaves = true; await P.goto(SITE);
  await P.waitForFunction(() => /Could not load the tree/.test(document.getElementById('toast').textContent));
  failLeaves = false; await P.waitForFunction(() => document.getElementById('toast').classList.contains('show') === false && leaves.length >= 3, null, { timeout: 15000 });
  await P.context().close();
});
await check('the tree updates for a visitor who is just watching (no refresh needed)', async () => {
  const W = await newPage(); await W.goto(SITE); await W.waitForFunction(() => leaves.length >= 3); const n0 = await leafCount(W);
  R.set('x', 1);   // (nothing) keep fake alive
  const buyer = await newPage(); await buyer.goto(SITE); await buyer.waitForFunction((n) => leaves.length === n, n0);
  await buyer.click('#buy'); await buyer.fill('#qtyNum', '3'); await buyer.dispatchEvent('#qtyNum', 'change');
  await Promise.all([buyer.waitForURL(/checkout\.stripe\.test/), buyer.click('#go')]);
  await sendWebhook('checkout.session.completed', paid(S.sessions[S.sessions.length - 1]));
  await W.waitForFunction((n) => leaves.length === n + 3, n0, { timeout: 30000 });
  await W.context().close(); await buyer.context().close();
});

// =============== 7. phone =================
await check('phone-size screen: buy window fits and Pay button is reachable', async () => {
  const ph = await newPage({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await ph.goto(SITE); await ph.waitForFunction(() => leaves.length >= 6);
  await ph.screenshot({ path: join(OUT, '5-phone-tree.png') });
  await ph.tap('#buy'); await ph.waitForSelector('#modal.show');
  const box = await ph.locator('#modal .box').boundingBox(), go = await ph.locator('#go').boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 390, 'window is inside the screen width'); assert.ok(go.y + go.height <= 780 + 1, 'Pay button is on screen (or scrollable inside the window)');
  await ph.screenshot({ path: join(OUT, '6-phone-buy.png') }); await ph.context().close();
});

await check('no JavaScript errors anywhere in the whole run', async () => { assert.equal(problems.length, 0, problems.slice(0, 6).join(' || ')); });

console.log('\n' + results.join('\n'));
const failed = results.filter(r => r.startsWith('FAIL')).length;
console.log(`\n${results.length - failed}/${results.length} passed. Screenshots in ${OUT}`);
await browser.close(); server.close(); R.close(); S.close();
process.exit(failed ? 1 : 0);
