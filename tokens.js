// Token packages people can buy. Edit prices and amounts here.
module.exports = {
  currency: 'USD',
  packages: [
    { id: 't100',  tokens: 100,  priceCents: 1099 },
    { id: 't200',  tokens: 200,  priceCents: 2099 },
    { id: 't500',  tokens: 500,  priceCents: 4999, tag: 'Popular' },
    { id: 't1000', tokens: 1000, priceCents: 8999, tag: 'Best value' },
  ],
};

// Premium membership, paid for with tokens. Edit the price and length here.
module.exports.premium = { tokens: 300, days: 30 };
