# Putting the Leaf Tree online

You don't need to write any code. This is about 30 minutes of clicking and pasting.

**What you'll end up with:** a website where someone picks a number of leaves, paints them, pays on Stripe's own page, and their leaves appear on the tree by themselves.

**What's in this folder**

| Folder / file | What it is |
|---|---|
| `public/index.html` | The website itself. You can double-click it to see a demo with fake leaves and no payment. |
| `api/` | The small server pieces that talk to Stripe and the database. |
| `lib/` | Shared rules (who owns which leaf spot, cleaning names, and so on). |
| `test/` | Automatic checks. You can ignore this folder. |

---

## Step 1. Put the folder on Vercel

The easiest way without a terminal is through GitHub.

1. Create a free account at github.com if you don't have one. Click **New repository**, name it `leaf-tree`, keep it **Private**, and create it.
2. On the new repo page click **uploading an existing file**. Drag in everything from inside this folder (the `public`, `api`, `lib`, `test` and `scripts` folders plus `package.json`, `vercel.json` and this file). Click **Commit changes**.
3. Go to vercel.com, click **Add New… → Project**, and import the `leaf-tree` repo.
4. On the settings screen leave **Framework Preset** as **Other**. Leave Build Command empty. Click **Deploy**.

The site will load, but it can't take payments yet. That's the next steps.

## Step 2. Add the database (free)

1. In your Vercel project, open the **Storage** tab (Vercel may also call it **Marketplace**).
2. Choose **Upstash** → **Redis**, pick the **free** plan, and connect it to your leaf-tree project.
3. Open **Settings → Environment Variables**. You should now see two new variables that contain a URL and a token. Their names usually look like `KV_REST_API_URL` and `KV_REST_API_TOKEN`, or `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`. The site understands both.

> **If you don't see anything like that:** open your database in the Upstash dashboard, find the **REST API** section, and copy the URL and token it shows (not the `redis://` address). Add them in Vercel as `REDIS_REST_URL` and `REDIS_REST_TOKEN`.

## Step 3. Add your settings

Still in **Settings → Environment Variables**, add these:

| Name | What to put | Where to find it |
|---|---|---|
| `STRIPE_SECRET_KEY` | Starts with `sk_live_` (or `sk_test_` for testing) | Stripe → Developers → API keys. **Never paste this into chat or email.** |
| `STRIPE_PRICE_ID` | `price_1UhR8bRQeU8omus4KZAu86Wk` | The Leaf product you made |
| `ADMIN_KEY` | Make up a long phrase, at least 12 characters | Only you will know it. It lets you hide leaves. |

**Important:** a Stripe price only works with the key from the same mode. A price made in live mode needs the `sk_live_` key, and a test-mode price needs the `sk_test_` key. If you're not sure which mode your price is in, see "Testing safely" below.

## Step 4. Tell Stripe where to send "someone paid" messages

This is the step that puts leaves on the tree.

1. Redeploy first so the site has your new settings: Vercel → **Deployments** → the three dots on the latest one → **Redeploy**.
2. Copy your site's address (for example `https://leaf-tree-yourname.vercel.app`).
3. In Stripe go to **Developers → Webhooks** (Stripe may call this **Event destinations**) and add an endpoint.
   - **URL:** your site address followed by `/api/webhook`, for example `https://leaf-tree-yourname.vercel.app/api/webhook`
   - **Events:** `checkout.session.completed` and `checkout.session.expired`
4. Stripe will show a **signing secret** that starts with `whsec_`. Copy it.
5. Back in Vercel, add one more setting: `STRIPE_WEBHOOK_SECRET` = that `whsec_…` value. Then **Redeploy** again.

## Step 5. Try it

1. Open your site and click **Add leaves**. Buy 1 leaf.
2. Pay on Stripe's page. You'll come back to the site and see your leaf appear.
3. In Stripe, open the webhook you made. Its recent deliveries should show a **200** response.

If the leaf doesn't appear, open Stripe → Webhooks → your endpoint → look at the failed delivery. The error message there usually says what's wrong, and it's most often a missing or mistyped setting from step 3 or 4.

### Testing safely

If you'd rather not use real money for the first try, switch Stripe to **test mode**, create a test copy of your Leaf product at $1 to get a test `price_…`, and use the test `sk_test_` key and a test webhook. Pay with the fake card `4242 4242 4242 4242` (any future date, any 3 digits). Once it works, swap in your live key, live price and live webhook secret.

Or test with live keys and a real $1, then refund yourself in Stripe. That works too.

---

## Running the tree day to day

**Hiding a leaf (for a rude name or message).** Open your site with `#admin` on the end of the address, for example `https://leaf-tree-yourname.vercel.app/#admin`. Type your `ADMIN_KEY`. Then tap any leaf and press **Hide leaf**. The name and message are blanked for everyone, the leaf stays on the tree, and you can unhide it the same way. Refund the buyer in Stripe if you want to. When you open admin mode it also warns you if any order needs attention.

**Refunds.** Do these in the Stripe dashboard (Payments → the payment → Refund). The leaf stays on the tree unless you hide it.

**Cost.** Vercel's free plan and Upstash's free plan should be plenty for a thousand leaves. Stripe takes a fee on every payment, and a fixed part of that fee is charged per payment, not per leaf. So a person who buys 10 leaves in one go costs you much less in fees than 10 separate $1 buyers. Check Stripe's pricing page for what applies to your account, especially for USD charges to an Australian account. If the site gets very busy, glance at the usage graph in your Upstash dashboard, because free-plan limits can change and I couldn't confirm the current ones. Also remember this is income, so check what tax you owe.

## Things it does not do yet

- **Founding leaves limit per person.** The limit of 3 founding leaves applies to each purchase. Someone could buy 3, then buy 3 more. Stopping that properly needs the buyer's email, which is something we can add.
- **A picture when you share the link on Facebook.** The link works, but the preview card will be plain text until we add an image and your final address.
- **Spam-proofing is basic.** Links are stripped from names and messages, and each visitor can only start about 10 checkouts per 10 minutes. Swear words are not filtered, on purpose.
- **A buyer who closes the browser right after paying** still gets their leaves, because the tree is updated from Stripe's message, not from the buyer's browser. They just won't see the celebration screen.

## If you want to change the tree's shape

The tree is drawn from rules inside `public/index.html`. If those rules change, the server needs to be told: run `npm run bake` once (this needs Node.js on a computer), or ask Claude to do it. The automatic checks in `test/` fail loudly if you forget.
