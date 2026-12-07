const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Order = require('../models/Order');
const Return = require('../models/Return');
const Product = require('../models/Product');
const Business = require('../models/Business');
const Notification = require('../models/Notification');
const { createReturn } = require('../controllers/return.controller');
const { handleReturn } = require('../controllers/business.controller');

const id = () => new mongoose.Types.ObjectId();
const response = () => ({ status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });

test('createReturn updates order status to return_requested and appends timeline', async t => {
  const custId = id();
  const bizId = id();
  const prodId = id();
  const order = {
    _id: id(),
    orderId: 'ORD-2026-00050',
    customer: custId,
    business: bizId,
    status: 'delivered',
    timeline: [],
    items: [{ product: prodId, quantity: 1 }],
    save: t.mock.fn(async function () { return this; }),
  };

  t.mock.method(Order, 'findById', async () => order);
  t.mock.method(Return, 'findOne', async () => null);
  t.mock.method(Product, 'findById', () => ({ select: async () => ({ name: 'Item' }) }));
  t.mock.method(Return, 'countDocuments', async () => 0);
  t.mock.method(Return.prototype, 'save', async function () { return this; });
  t.mock.method(Business, 'findById', () => ({ select: async () => ({ owner: id() }) }));
  t.mock.method(Notification.prototype, 'save', async function () { return this; });

  const res = response();
  await createReturn({
    user: { userId: String(custId) },
    body: { orderId: String(order._id), productId: String(prodId), reason: 'Damaged', description: 'Broken' },
  }, res);

  assert.equal(res.code, 201);
  assert.equal(order.status, 'return_requested');
  assert.equal(order.timeline.length, 1);
  assert.equal(order.timeline[0].status, 'return_requested');
  assert.equal(order.save.mock.callCount(), 1);
});

test('createReturn rejects duplicate pending or approved return for the same item with 409', async t => {
  const custId = id();
  const prodId = id();
  const order = {
    _id: id(),
    customer: custId,
    business: id(),
    status: 'return_requested',
    items: [{ product: prodId, quantity: 1 }],
  };

  t.mock.method(Order, 'findById', async () => order);
  t.mock.method(Return, 'findOne', async () => ({ _id: id(), status: 'pending' }));

  const res = response();
  await createReturn({
    user: { userId: String(custId) },
    body: { orderId: String(order._id), productId: String(prodId), reason: 'Damaged' },
  }, res);

  assert.equal(res.code, 409);
  assert.equal(res.body.error, 'RETURN_EXISTS');
});

test('handleReturn with approved updates order status to returned', async t => {
  const bizId = id();
  const ret = {
    _id: id(),
    returnId: 'RET-00001',
    order: id(),
    business: bizId,
    customer: id(),
    status: 'pending',
    save: t.mock.fn(async function () { return this; }),
  };
  const order = {
    _id: ret.order,
    status: 'return_requested',
    timeline: [],
    save: t.mock.fn(async function () { return this; }),
  };

  t.mock.method(Return, 'findById', async () => ret);
  t.mock.method(Order, 'findById', async () => order);
  t.mock.method(Notification.prototype, 'save', async function () { return this; });

  const res = response();
  await handleReturn({
    user: { businessId: String(bizId) },
    params: { returnId: String(ret._id) },
    body: { status: 'approved', adminNote: 'Approved' },
  }, res);

  assert.equal(res.code, 200);
  assert.equal(order.status, 'returned');
  assert.equal(order.timeline[0].status, 'returned');
  assert.equal(order.save.mock.callCount(), 1);
});

test('handleReturn with rejected reverts order status to delivered when no other active returns remain', async t => {
  const bizId = id();
  const ret = {
    _id: id(),
    returnId: 'RET-00002',
    order: id(),
    business: bizId,
    customer: id(),
    status: 'pending',
    save: t.mock.fn(async function () { return this; }),
  };
  const order = {
    _id: ret.order,
    status: 'return_requested',
    timeline: [],
    save: t.mock.fn(async function () { return this; }),
  };

  t.mock.method(Return, 'findById', async () => ret);
  t.mock.method(Order, 'findById', async () => order);
  t.mock.method(Return, 'find', () => ({ select: () => ({ lean: async () => [{ status: 'rejected' }] }) }));
  t.mock.method(Notification.prototype, 'save', async function () { return this; });

  const res = response();
  await handleReturn({
    user: { businessId: String(bizId) },
    params: { returnId: String(ret._id) },
    body: { status: 'rejected', adminNote: 'Item was used' },
  }, res);

  assert.equal(res.code, 200);
  assert.equal(order.status, 'delivered');
  assert.equal(order.timeline[0].status, 'delivered');
  assert.equal(order.save.mock.callCount(), 1);
});
