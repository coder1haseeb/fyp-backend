const test = require('node:test');
const assert = require('node:assert/strict');
const Complaint = require('../models/Complaint');
const Business = require('../models/Business');
const Order = require('../models/Order');
const Admin = require('../models/Admin');
const Notification = require('../models/Notification');
const mongoose = require('mongoose');
const [A1, A2, CUST] = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
const { createComplaint, adminUpdate, getImages } = require('../controllers/complaint.controller');

const response = () => ({ status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } });
const lean = (value) => ({ lean: async () => value });
const baseReq = (body = {}) => ({ user: { userId: 'cust1' }, body: { businessId: 'biz1', subject: 'Late', description: 'Order came very late', ...body } });

test('creates a complaint and notifies every admin', async t => {
  t.mock.method(Business, 'findById', () => ({ select: async () => ({ _id: 'biz1', storeName: 'Shop' }) }));
  t.mock.method(Complaint, 'countDocuments', async () => 0);
  const created = t.mock.method(Complaint, 'create', async data => ({ _id: 'c1', ...data, toObject() { const { toObject, ...rest } = this; return rest; } }));
  t.mock.method(Admin, 'find', () => ({ select: () => lean([{ _id: A1 }, { _id: A2 }]) }));
  const saved = [];
  t.mock.method(Notification.prototype, 'save', async function () { saved.push(this.recipient); return this; });

  const res = response();
  await createComplaint(baseReq(), res);
  assert.equal(res.code, 201);
  assert.equal(created.mock.calls[0].arguments[0].customer, 'cust1');
  assert.deepEqual(saved.map(String), [String(A1), String(A2)]);
  assert.equal(res.body.data.images, undefined);
});

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

test('stores screenshots and keeps them out of the response', async t => {
  t.mock.method(Business, 'findById', () => ({ select: async () => ({ _id: 'biz1', storeName: 'Shop' }) }));
  t.mock.method(Complaint, 'countDocuments', async () => 0);
  const created = t.mock.method(Complaint, 'create', async data => ({ ...data, toObject() { const { toObject, ...rest } = this; return rest; } }));
  t.mock.method(Admin, 'find', () => ({ select: () => lean([]) }));
  const res = response();
  await createComplaint(baseReq({ images: [PNG, PNG] }), res);
  assert.equal(res.code, 201);
  assert.equal(created.mock.calls[0].arguments[0].imageCount, 2);
  assert.equal(res.body.data.images, undefined);
  assert.equal(res.body.data.imageCount, 2);
});

test('rejects too many, oversized, or non-image attachments', async () => {
  const bad = [[PNG, PNG, PNG, PNG], ['data:text/html;base64,PGI+'], ['data:image/png;base64,' + 'A'.repeat(2 * 1024 * 1024)], 'not-an-array'];
  for (const images of bad) {
    const res = response();
    await createComplaint(baseReq({ images }), res);
    assert.equal(res.code, 400);
    assert.equal(res.body.error, 'INVALID_IMAGES');
  }
});

test('only the owner or a super admin can read screenshots', async t => {
  t.mock.method(Complaint, 'findById', () => ({ select: () => lean({ customer: CUST, images: [PNG] }) }));
  let res = response();
  await getImages({ params: { complaintId: 'c1' }, user: { role: 'customer', userId: String(new mongoose.Types.ObjectId()) } }, res);
  assert.equal(res.code, 404);
  res = response();
  await getImages({ params: { complaintId: 'c1' }, user: { role: 'customer', userId: String(CUST) } }, res);
  assert.deepEqual(res.body.data.images, [PNG]);
  res = response();
  await getImages({ params: { complaintId: 'c1' }, user: { role: 'super_admin', userId: 'x' } }, res);
  assert.equal(res.body.data.images.length, 1);
});

test('rejects unknown store', async t => {
  t.mock.method(Business, 'findById', () => ({ select: async () => null }));
  const res = response();
  await createComplaint(baseReq(), res);
  assert.equal(res.code, 404);
});

test('rejects an order that belongs to another customer', async t => {
  t.mock.method(Business, 'findById', () => ({ select: async () => ({ storeName: 'Shop' }) }));
  t.mock.method(Order, 'findById', () => ({ select: async () => ({ customer: 'someone-else', business: 'biz1' }) }));
  const res = response();
  await createComplaint(baseReq({ orderId: 'ord1' }), res);
  assert.equal(res.code, 400);
});

test('enforces the daily per-store limit', async t => {
  t.mock.method(Business, 'findById', () => ({ select: async () => ({ storeName: 'Shop' }) }));
  t.mock.method(Complaint, 'countDocuments', async () => 3);
  const create = t.mock.method(Complaint, 'create', async () => ({}));
  const res = response();
  await createComplaint(baseReq(), res);
  assert.equal(res.code, 429);
  assert.equal(create.mock.callCount(), 0);
});

test('admin update sets resolvedAt and notifies the customer', async t => {
  const complaint = {
    status: 'open', adminNote: '', customer: CUST, complaintId: 'CMP-1', business: { storeName: 'Shop' },
    save: t.mock.fn(async function () { return this; }),
  };
  t.mock.method(Complaint, 'findById', () => ({ populate: async () => complaint }));
  const saved = [];
  t.mock.method(Notification.prototype, 'save', async function () { saved.push(this.recipientModel); return this; });

  const res = response();
  await adminUpdate({ params: { complaintId: 'c1' }, body: { status: 'resolved', adminNote: 'Refunded' } }, res);
  await new Promise(r => setImmediate(r));
  assert.equal(res.code, 200);
  assert.equal(complaint.status, 'resolved');
  assert.ok(complaint.resolvedAt instanceof Date);
  assert.deepEqual(saved, ['Customer']);
});
