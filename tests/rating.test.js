const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Rating = require('../models/Rating');
const Business = require('../models/Business');
const Product = require('../models/Product');
const Order = require('../models/Order');
const Admin = require('../models/Admin');
const Notification = require('../models/Notification');
const { submitRating, deleteRating, getEligibility, qualifyingOrder, recalculate } = require('../controllers/rating.controller');
const { getBusinesses } = require('../controllers/admin.controller');

const id = () => new mongoose.Types.ObjectId();
const [CUST, BIZ, PROD, OWNER] = [id(), id(), id(), id()];
const response = () => ({ status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });
const sel = (v) => ({ select: () => ({ sort: async () => v, lean: async () => v, then: (r) => Promise.resolve(v).then(r) }) });
const req = (body) => ({ user: { userId: String(CUST), role: 'customer' }, body: { businessId: String(BIZ), stars: 4, comment: 'Good', ...body } });

function mockStore(t, store = { _id: BIZ, storeName: 'Shop', owner: OWNER, rating: 0, totalReviews: 0 }) {
  t.mock.method(Business, 'findById', () => ({ select: async () => store }));
}

test('eligibility query: delivered, or paid and not cancelled', () => {
  const q = qualifyingOrder('c', 'b');
  assert.deepEqual(q.$or, [{ status: 'delivered' }, { paymentStatus: 'paid', status: { $ne: 'cancelled' } }]);
  assert.equal(q.customer, 'c');
  assert.equal(q.business, 'b');
});

test('blocks rating a store without a qualifying order', async t => {
  mockStore(t);
  t.mock.method(Order, 'findOne', () => sel(null));
  const res = response();
  await submitRating(req(), res);
  assert.equal(res.code, 403);
  assert.equal(res.body.error, 'NOT_ELIGIBLE');
});

test('blocks rating a product that is not in a qualifying order', async t => {
  mockStore(t);
  t.mock.method(Product, 'findOne', () => ({ select: async () => ({ name: 'Tea' }) }));
  const orderQuery = t.mock.method(Order, 'findOne', () => sel(null));
  const res = response();
  await submitRating(req({ productId: String(PROD) }), res);
  assert.equal(res.code, 403);
  assert.equal(String(orderQuery.mock.calls[0].arguments[0]['items.product']), String(PROD));
});

test('creates a store rating, updates aggregates and notifies the owner', async t => {
  mockStore(t);
  t.mock.method(Order, 'findOne', () => sel({ _id: id() }));
  t.mock.method(Rating, 'findOne', () => ({ select: async () => null }));
  const upsert = t.mock.method(Rating, 'findOneAndUpdate', async (filter, update) => ({ _id: id(), ...update.$set, customer: { fullName: 'Ali Khan' } }));
  t.mock.method(Rating, 'aggregate', async () => [{ avg: 1.5, count: 2 }]);
  const bizUpdate = t.mock.method(Business, 'updateOne', async () => ({}));
  t.mock.method(Admin, 'find', () => ({ select: () => ({ lean: async () => [{ _id: id() }] }) }));
  const recipients = [];
  t.mock.method(Notification.prototype, 'save', async function () { recipients.push(this.recipientModel); return this; });

  const res = response();
  await submitRating(req({ stars: 1 }), res);
  await new Promise(r => setImmediate(r));
  assert.equal(res.code, 201);
  assert.equal(upsert.mock.calls[0].arguments[0].product, null);
  assert.deepEqual(bizUpdate.mock.calls[0].arguments[1], { $set: { rating: 1.5, totalReviews: 2 } });
  assert.equal(res.body.data.rating, 1.5);
  assert.deepEqual(recipients.sort(), ['Admin', 'BusinessOwner']); // owner on new rating, admins because avg fell below 2
});

test('editing an existing rating returns 200 and does not notify the owner again', async t => {
  mockStore(t, { _id: BIZ, storeName: 'Shop', owner: OWNER, rating: 4, totalReviews: 1 });
  t.mock.method(Order, 'findOne', () => sel({ _id: id() }));
  t.mock.method(Rating, 'findOne', () => ({ select: async () => ({ _id: id() }) }));
  t.mock.method(Rating, 'findOneAndUpdate', async (f, u) => ({ _id: id(), ...u.$set }));
  t.mock.method(Rating, 'aggregate', async () => [{ avg: 5, count: 1 }]);
  t.mock.method(Business, 'updateOne', async () => ({}));
  const recipients = [];
  t.mock.method(Notification.prototype, 'save', async function () { recipients.push(this.recipientModel); return this; });
  const res = response();
  await submitRating(req({ stars: 5 }), res);
  await new Promise(r => setImmediate(r));
  assert.equal(res.code, 200);
  assert.deepEqual(recipients, []);
});

test('product ratings update the product, not the store', async t => {
  t.mock.method(Rating, 'aggregate', async () => []);
  const prodUpdate = t.mock.method(Product, 'updateOne', async () => ({}));
  const bizUpdate = t.mock.method(Business, 'updateOne', async () => ({}));
  const out = await recalculate({ business: BIZ, product: PROD });
  assert.deepEqual(out, { rating: 0, totalReviews: 0 });
  assert.equal(prodUpdate.mock.callCount(), 1);
  assert.equal(bizUpdate.mock.callCount(), 0);
});

test('only the author or a super admin can delete a rating', async t => {
  const doc = { customer: CUST, business: BIZ, product: null, deleteOne: t.mock.fn(async () => {}) };
  t.mock.method(Rating, 'findById', async () => doc);
  t.mock.method(Rating, 'aggregate', async () => []);
  t.mock.method(Business, 'updateOne', async () => ({}));
  let res = response();
  await deleteRating({ params: { ratingId: 'r' }, user: { userId: String(id()), role: 'customer' } }, res);
  assert.equal(res.code, 404);
  assert.equal(doc.deleteOne.mock.callCount(), 0);
  res = response();
  await deleteRating({ params: { ratingId: 'r' }, user: { userId: 'admin', role: 'super_admin' } }, res);
  assert.equal(res.code, 200);
  assert.equal(doc.deleteOne.mock.callCount(), 1);
});

test('eligibility lists rateable products with the customer\'s own ratings', async t => {
  t.mock.method(Order, 'find', () => ({ select: () => ({ lean: async () => [{ items: [{ product: PROD }, { product: PROD }] }] }) }));
  t.mock.method(Product, 'find', () => ({ select: () => ({ lean: async () => [{ _id: PROD, name: 'Tea', images: ['x.png'] }] }) }));
  t.mock.method(Rating, 'find', () => ({ select: () => ({ lean: async () => [{ product: PROD, stars: 3, comment: '' }] }) }));
  const res = response();
  await getEligibility({ user: { userId: String(CUST) }, query: { businessId: String(BIZ) } }, res);
  assert.equal(res.body.data.canRateStore, true);
  assert.equal(res.body.data.myStoreRating, null);
  assert.equal(res.body.data.products.length, 1);
  assert.equal(res.body.data.products[0].myRating.stars, 3);
});

test('admin low-rating filter returns approved stores under 2 stars that have reviews', async t => {
  const chain = { populate() { return this; }, sort(s) { chain.sorted = s; return this; }, skip() { return this; }, limit() { return this; }, lean: async () => [] };
  const count = t.mock.method(Business, 'countDocuments', async () => 0);
  t.mock.method(Business, 'find', () => chain);
  const res = response();
  await getBusinesses({ query: { lowRating: 'true' } }, res);
  assert.deepEqual(count.mock.calls[0].arguments[0], { approvalStatus: 'approved', totalReviews: { $gt: 0 }, rating: { $lt: 2 } });
  assert.deepEqual(chain.sorted, { rating: 1, totalReviews: -1 });
});

test('recalculate casts string IDs to ObjectId for aggregate $match', async t => {
  const agg = t.mock.method(Rating, 'aggregate', async () => [{ avg: 4.5, count: 2 }]);
  t.mock.method(Business, 'updateOne', async () => ({}));
  t.mock.method(Product, 'updateOne', async () => ({}));

  await recalculate({ business: String(BIZ) });
  await recalculate({ business: String(BIZ), product: String(PROD) });

  const storeMatch = agg.mock.calls[0].arguments[0][0].$match;
  assert.ok(storeMatch.business instanceof mongoose.Types.ObjectId);
  assert.equal(String(storeMatch.business), String(BIZ));
  assert.equal(storeMatch.product, null);

  const productMatch = agg.mock.calls[1].arguments[0][0].$match;
  assert.ok(productMatch.product instanceof mongoose.Types.ObjectId);
  assert.equal(String(productMatch.product), String(PROD));
});
