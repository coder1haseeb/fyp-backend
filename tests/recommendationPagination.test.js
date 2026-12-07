const test = require('node:test');
const assert = require('node:assert/strict');
const Product = require('../models/Product');
const Customer = require('../models/Customer');
const Interaction = require('../models/Interaction');
const Impression = require('../models/RecommendationImpression');
const { getRecommendations } = require('../controllers/recommendation.controller');

test('recommendations load beyond 50 in batches of 10 and stop at the final batch', async t => {
  const products = Array.from({ length: 65 }, (_, i) => ({
    _id: String(i).padStart(24, '0'), name: `Product ${i}`, category: 'Home',
    createdAt: new Date('2026-01-01'), business: { city: 'Lahore' }, stockQty: 10,
  }));
  const chain = value => ({ sort() { return this; }, limit() { return this; }, populate() { return this; }, select() { return this; }, lean: async () => value });
  t.mock.method(Product, 'find', () => chain(products));
  t.mock.method(Interaction, 'find', () => chain([]));
  t.mock.method(Customer, 'findById', () => chain({ city: 'Lahore' }));
  const impressions = t.mock.method(Impression, 'insertMany', async () => {});
  const ids = [];
  let offset = 0;
  for (const [index, expected] of [30, 10, 10, 10, 5].entries()) {
    const res = { status(code) { assert.equal(code, 200); return this; }, json(body) { this.body = body; } };
    await getRecommendations({ user: { userId: 'customer' }, query: { offset: String(offset), limit: index === 0 ? '30' : '10' } }, res);
    assert.equal(res.body.data.products.length, expected);
    ids.push(...res.body.data.products.map(product => product._id));
    assert.equal(res.body.data.pagination.total, 65);
    assert.equal(res.body.data.recommendationMode, 'popular', 'customers without activity must get general suggestions');
    assert.equal(res.body.data.pagination.hasMore, index < 4);
    assert.equal(impressions.mock.calls[index].arguments[0][0].position, offset);
    offset = res.body.data.pagination.nextOffset;
  }
  assert.equal(ids.length, 65);
  assert.equal(new Set(ids).size, 65);
});
