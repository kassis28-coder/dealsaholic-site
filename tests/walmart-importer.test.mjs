import assert from 'node:assert/strict';
import test from 'node:test';
import { moneyFrom, normalizeSlickdealsItem, normalizeWalmartItem, isWalmartDestination } from '../netlify/functions/fetch-walmart-deals.mjs';

test('parses thousands separators without truncating the amount', () => {
  assert.equal(moneyFrom('$1,299.99'), 1299.99);
  assert.equal(moneyFrom('Was $2,052.00'), 2052);
});

test('does not treat Walmart Cash/rewards as the selling price', () => {
  assert.equal(moneyFrom('$13 Walmart Cash'), null);
  const deal = normalizeWalmartItem({
    usItemId: '123', name: 'Fisher-Price DJ Table',
    priceInfo: { currentPrice: { price: 29.99, priceString: '$29.99' }, wasPrice: { price: 52 } },
  });
  assert.equal(deal.price, '$29.99');
  assert.equal(deal.originalPrice, '$52.00');
});

test('only accepts Walmart destinations, including wrapped Walmart links', () => {
  assert.equal(isWalmartDestination('https://www.walmart.com/ip/123'), true);
  assert.equal(isWalmartDestination('https://goto.walmart.com/c/1/2/3?u=https%3A%2F%2Fwww.walmart.com%2Fip%2F123'), true);
  assert.equal(isWalmartDestination('https://www.amazon.com/dp/B000000000'), false);
});

test('RSS parser keeps comma-separated sale and original prices', () => {
  const item = '<item><title>Walmart 4K TV $1,299.99 (was $2,052.00)</title><guid>thread-42</guid><link>https://www.walmart.com/ip/42</link></item>';
  const deal = normalizeSlickdealsItem(item);
  assert.equal(deal.price, '$1299.99');
  assert.equal(deal.originalPrice, '$2052.00');
  assert.match(deal.url, /walmart\.com/);
});
