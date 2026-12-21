// Token purchases.
//
// PAYMENTS_PROVIDER decides how people pay:
//   off  (default) - buying is switched off; the page says it's coming soon
//   test           - no money changes hands; tokens are added instantly. For the staging site only.
//   stripe         - Stripe Checkout. Needs STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET (see the README).
//
// Note: Stripe's rules don't allow sexually explicit services, and it can close an account and hold its
// funds if it decides a site breaks them. Adult sites usually use CCBill, Segpay, Epoch or Verotel instead.
// The flow for any provider is:
//   1. startPurchase() creates a pending order and returns the provider's checkout URL.
//   2. The provider calls a webhook on our server when the payment succeeds.
//   3. The webhook verifies the provider's signature, then calls completeOrder(orderId, providerRef).
// Tokens are only ever credited by completeOrder, exactly once per order.
const { q, transaction } = require('./db');
const config = require('./tokens');

const crypto = require('crypto');

const STRIPE_KEY = (process.env.STRIPE_SECRET_KEY || '').trim();
const STRIPE_WEBHOOK_SECRET = (process.env.STRIPE_WEBHOOK_SECRET || '').trim();
const STRIPE_API = process.env.STRIPE_API_BASE || 'https://api.stripe.com';

let PROVIDER = ['test', 'stripe'].includes(process.env.PAYMENTS_PROVIDER) ? process.env.PAYMENTS_PROVIDER : 'off';
if (PROVIDER === 'stripe' && (!STRIPE_KEY || !STRIPE_WEBHOOK_SECRET)) {
  console.warn('[payments] PAYMENTS_PROVIDER=stripe but STRIPE_SECRET_KEY or STRIPE_WEBHOOK_SECRET is missing: buying is switched off.');
  PROVIDER = 'off';
}
if (PROVIDER === 'stripe') console.log(`[payments] Stripe ${STRIPE_KEY.startsWith('sk_live_') ? 'LIVE' : 'test'} mode`);

const httpError = (status, message) => Object.assign(new Error(message), { status });

// includeOwnerTest: the caller is an owner account, so the hidden $0.50 test package is allowed.
function packageById(id, includeOwnerTest = false) {
  if (includeOwnerTest && id === config.ownerTestPackage.id) return config.ownerTestPackage;
  return config.packages.find(p => p.id === id);
}
function packagesFor(isOwner) {
  return isOwner && PROVIDER !== 'test' ? [...config.packages, config.ownerTestPackage] : config.packages;
}

// Credit an order's tokens. Safe to call more than once: only the first call credits anything.
function completeOrder(orderId, providerRef) {
  return transaction(() => {
    const order = q.orderById.get(orderId);
    if (!order) throw new Error(`Unknown order ${orderId}`);
    const { changes } = q.markOrderPaid.run(providerRef, orderId);
    if (changes === 0 || !order.user_id) return { credited: false, order };
    q.credit.run(order.tokens, order.user_id);
    q.addLedger.run(order.user_id, order.tokens, 'purchase', null, orderId, `Bought ${order.tokens} tokens`);
    return { credited: true, order };
  });
}

// Returns { status: 'paid', balance } (test), or { status: 'redirect', url } (Stripe).
// baseUrl is the site's address, for the pages Stripe sends people back to.
async function startPurchase(user, packageId, baseUrl, isOwner = false) {
  if (PROVIDER === 'off') {
    const err = new Error("Buying tokens isn't available yet.");
    err.status = 503;
    throw err;
  }
  const pkg = packageById(packageId, isOwner);
  if (!pkg) {
    const err = new Error('Unknown token package.');
    err.status = 400;
    throw err;
  }
  const { lastInsertRowid } = q.createOrder.run(user.id, pkg.id, pkg.tokens, pkg.priceCents, config.currency, PROVIDER);
  const orderId = Number(lastInsertRowid);

  if (PROVIDER === 'test') {
    completeOrder(orderId, `test-${orderId}`);
    return { status: 'paid', orderId, balance: q.balance.get(user.id).tokens };
  }
  if (PROVIDER === 'stripe') {
    const session = await stripe('POST', '/v1/checkout/sessions', {
      mode: 'payment',
      'line_items[0][quantity]': 1,
      'line_items[0][price_data][currency]': config.currency.toLowerCase(),
      'line_items[0][price_data][unit_amount]': pkg.priceCents,
      'line_items[0][price_data][product_data][name]': `${pkg.tokens.toLocaleString('en-US')} QuickFlirt tokens`,
      client_reference_id: String(orderId),
      'metadata[order_id]': String(orderId),
      'metadata[user_id]': String(user.id),
      'payment_intent_data[metadata][order_id]': String(orderId),
      customer_email: user.email,
      success_url: `${baseUrl}/?purchase=success`,
      cancel_url: `${baseUrl}/?purchase=cancelled`,
    }, `order-${orderId}`);
    if (!session.url) throw new Error('Stripe returned no checkout URL');
    q.setOrderRef.run(session.id, orderId);
    return { status: 'redirect', orderId, url: session.url };
  }
  throw new Error(`Provider ${PROVIDER} is not implemented`);
}

// ---- Stripe ------------------------------------------------------------------------
// Calls the Stripe API directly (no SDK needed). Body is form-encoded, as Stripe expects.
async function stripe(method, path, params, idempotencyKey) {
  const headers = { Authorization: `Bearer ${STRIPE_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const res = await fetch(STRIPE_API + path, {
    method, headers, body: params ? new URLSearchParams(params).toString() : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Stripe ${res.status}: ${data.error?.message || 'request failed'}`);
  return data;
}

// Checks the Stripe-Signature header (https://docs.stripe.com/webhooks#verify-manually).
function verifyStripeSignature(rawBody, header, secret = STRIPE_WEBHOOK_SECRET, toleranceSec = 300) {
  if (!header || !secret) return false;
  const parts = String(header).split(',').map(p => p.split('='));
  const t = Number(parts.find(([k]) => k === 't')?.[1]);
  const sigs = parts.filter(([k]) => k === 'v1').map(([, v]) => v);
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - t) > toleranceSec) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest();
  return sigs.some(s => {
    const got = Buffer.from(s, 'hex');
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  });
}

// Handles a verified webhook event. Returns { credited, order } when tokens were added.
function handleStripeEvent(event) {
  const s = event.data?.object || {};
  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    if (s.payment_status !== 'paid') return { credited: false }; // e.g. bank debit still pending
    const orderId = Number(s.metadata?.order_id || s.client_reference_id);
    const order = orderId && q.orderById.get(orderId);
    if (!order || order.provider !== 'stripe') {
      console.warn(`[payments] Stripe session ${s.id} has no matching order`);
      return { credited: false };
    }
    if (s.amount_total !== order.price_cents || String(s.currency).toUpperCase() !== order.currency) {
      console.error(`[payments] Stripe session ${s.id} amount ${s.amount_total} ${s.currency} doesn't match order ${orderId}`);
      return { credited: false };
    }
    return completeOrder(orderId, s.id);
  }
  if (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed') {
    const orderId = Number(s.metadata?.order_id || s.client_reference_id);
    if (orderId) q.markOrderFailed.run(orderId);
    return { credited: false };
  }
  if (event.type === 'charge.refunded' || event.type === 'charge.dispute.created') {
    // Tokens aren't taken back automatically: check the user on the Moderation page.
    console.warn(`[payments] Stripe ${event.type} for order ${s.metadata?.order_id || '?'} (${s.id})`);
  }
  return { credited: false };
}

module.exports = { PROVIDER, startPurchase, completeOrder, packageById, packagesFor, verifyStripeSignature, handleStripeEvent };
