const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Customer = require('../models/Customer');
const Interaction = require('../models/Interaction');
const Impression = require('../models/RecommendationImpression');
const Product = require('../models/Product');
const recommendations = require('../utils/personalizedRecommendations');
const { getOverview, getCustomer } = require('../controllers/adminPersonalization.controller');
const router = require('../routes/admin.routes');
const { validationResult } = require('express-validator');

const response = () => ({ code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } });
const chain = value => ({ select() { return this; }, sort() { return this; }, skip() { return this; }, limit() { return this; }, populate() { return this; }, lean: async () => value });

test('overview searches literal email safely and returns scoped activity counts', async t => {
  const id = new mongoose.Types.ObjectId();
  const find = t.mock.method(Customer, 'find', () => chain([{ _id: id, fullName: 'Customer', email: 'a+b@example.com' }]));
  t.mock.method(Customer, 'countDocuments', async () => 1);
  let calls = 0;
  const activity = t.mock.method(Interaction, 'aggregate', async () => ++calls === 1
    ? [{ counts: [{ _id: 'view', count: 12 }, { _id: 'search', count: 3 }], users: [{ count: 2 }] }]
    : [{ _id: { customer: id, type: 'search' }, count: 2, lastActivity: new Date('2026-11-01') }]);
  t.mock.method(Impression, 'aggregate', async () => [{ count: 5 }]);
  const res = response();
  await getOverview({ query: { search: 'a+b@example.com', page: '1' } }, res);
  assert.equal(res.code, 200);
  assert.equal(find.mock.calls[0].arguments[0].$or[1].email.$regex, 'a\\+b@example\\.com');
  assert.equal(res.body.data.summary.views, 12);
  assert.equal(res.body.data.summary.recommendationRequests, 5);
  assert.equal(res.body.data.summary.usersWithActivity, 2);
  assert.equal(res.body.data.users[0].stats.searches, 2);
  assert.equal(res.body.data.users[0].stats.views, 0);
  assert.deepEqual(activity.mock.calls[1].arguments[0][0].$match.customer.$in, [id]);
});

test('customer preview preserves shared ranking, explains recent cart priority, and performs no writes', async t => {
  const id = new mongoose.Types.ObjectId(), productId = new mongoose.Types.ObjectId();
  const user = { _id: id, fullName: 'Customer', email: 'customer@example.com', city: 'Lahore' };
  const events = [{ customer: id, product: productId, interactionType: 'add_to_cart' }, { customer: id, product: productId, interactionType: 'view' }];
  const product = { _id: productId, name: 'Tea', category: 'Beverages', price: 100, business: { _id: new mongoose.Types.ObjectId(), storeName: 'Hafiz General Store' } };
  t.mock.method(Customer, 'findById', () => chain(user));
  const ranking = t.mock.method(recommendations, 'getPersonalizedRanking', async () => ({ model: 'lightgbm', ownInteractions: events,
    candidates: [{ product, recentCartInterest: 1, features: [0.5] }] }));
  const activity = t.mock.method(Interaction, 'aggregate', async () => [{ _id: 'add_to_cart', count: 1 }, { _id: 'view', count: 1 }]);
  const recent = t.mock.method(Interaction, 'find', () => chain([{ _id: 'event', product, interactionType: 'view', createdAt: new Date() }]));
  t.mock.method(Impression, 'aggregate', async () => [{ count: 3 }]);
  t.mock.method(Product, 'find', () => chain([product]));
  const impressionWrite = t.mock.method(Impression, 'insertMany', async () => assert.fail('admin previews must never record impressions'));
  const eventWrite = t.mock.method(Interaction, 'create', async () => assert.fail('admin previews must never record interactions'));
  const eventSave = t.mock.method(Interaction.prototype, 'save', async () => assert.fail('admin previews must never save feedback'));
  const res = response();
  await getCustomer({ params: { customerId: String(id) } }, res);
  assert.equal(res.code, 200);
  assert.equal(String(ranking.mock.calls[0].arguments[0]), String(id));
  assert.equal(String(activity.mock.calls[0].arguments[0][0].$match.customer), String(id));
  assert.equal(String(recent.mock.calls[0].arguments[0].customer), String(id));
  assert.equal(res.body.data.preview.model, 'lightgbm');
  assert.equal(res.body.data.preview.products[0].name, 'Tea');
  assert.ok(res.body.data.preview.products[0].reasons.includes('Recently added to cart — prioritized'));
  assert.equal(res.body.data.preferences.stores[0].name, 'Hafiz General Store');
  assert.equal(res.body.data.stats.recommendationRequests, 3);
  assert.equal(impressionWrite.mock.callCount() + eventWrite.mock.callCount() + eventSave.mock.callCount(), 0);
});

test('missing customers return 404 without generating a preview', async t => {
  t.mock.method(Customer, 'findById', () => chain(null));
  const ranking = t.mock.method(recommendations, 'getPersonalizedRanking', async () => assert.fail('must not rank missing customer'));
  const res = response();
  await getCustomer({ params: { customerId: '507f1f77bcf86cd799439011' } }, res);
  assert.equal(res.code, 404);
  assert.equal(ranking.mock.callCount(), 0);
});

test('overview supports empty data and customers without activity', async t => {
  t.mock.method(Customer, 'find', () => chain([]));
  t.mock.method(Customer, 'countDocuments', async () => 0);
  t.mock.method(Interaction, 'aggregate', async () => []);
  t.mock.method(Impression, 'aggregate', async () => []);
  const res = response();
  await getOverview({ query: {} }, res);
  assert.equal(res.code, 200);
  assert.deepEqual(res.body.data.users, []);
  assert.equal(res.body.data.summary.recommendationRequests, 0);
  assert.equal(res.body.data.summary.searches, 0);
});

test('personalization endpoints require super-admin role and validate customer identifiers', async () => {
  const authIndex = router.stack.findIndex(layer => layer.handle.name === 'auth');
  const authorize = router.stack[authIndex + 1].handle;
  for (const role of ['customer', 'business_admin']) {
    const res = response();
    authorize({ user: { role } }, res, () => assert.fail('must reject non-admin'));
    assert.equal(res.code, 403);
  }
  const route = router.stack.find(layer => layer.route?.path === '/recommendations/customers/:customerId').route;
  const req = { params: { customerId: 'invalid' } };
  for (const layer of route.stack) if (layer.handle.run) await layer.handle.run(req);
  assert.ok(validationResult(req).array().some(item => item.path === 'customerId'));
});
