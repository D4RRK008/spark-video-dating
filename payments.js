// Token purchases.
//
// PAYMENTS_PROVIDER decides how people pay:
//   off  (default) - buying is switched off; the page says it's coming soon
//   test           - no money changes hands; tokens are added instantly. For the staging site only.
//
// To take real payments, add a provider here (for adult content this is usually CCBill, Segpay, Epoch or
// Verotel; Stripe and PayPal don't allow sexually explicit services). The flow for any provider is:
//   1. startPurchase() creates a pending order and returns the provider's checkout URL.
//   2. The provider calls a webhook on our server when the payment succeeds.
//   3. The webhook verifies the provider's signature, then calls completeOrder(orderId, providerRef).
// Tokens are only ever credited by completeOrder, exactly once per order.
const { q, transaction } = require('./db');
const config = require('./tokens');

const PROVIDER = ['test'].includes(process.env.PAYMENTS_PROVIDER) ? process.env.PAYMENTS_PROVIDER : 'off';

function packageById(id) {
  return config.packages.find(p => p.id === id);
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

// Returns { status: 'paid', balance } (test), or { status: 'redirect', url } (real providers, later).
function startPurchase(user, packageId) {
  if (PROVIDER === 'off') {
    const err = new Error("Buying tokens isn't available yet.");
    err.status = 503;
    throw err;
  }
  const pkg = packageById(packageId);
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
  throw new Error(`Provider ${PROVIDER} is not implemented`);
}

module.exports = { PROVIDER, startPurchase, completeOrder, packageById };
