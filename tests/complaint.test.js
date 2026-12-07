const test = require('node:test');
const assert = require('node:assert/strict');
const Complaint = require('../models/Complaint');
const Business = require('../models/Business');
const Order = require('../models/Order');
const Admin = require('../models/Admin');
const BusinessOwner = require('../models/BusinessOwner');
const Notification = require('../models/Notification');
const mailer = require('../config/mailer');
const mongoose = require('mongoose');
const [A1, A2, CUST, BIZ, OWNER] = [
  new mongoose.Types.ObjectId(),
  new mongoose.Types.ObjectId(),
  new mongoose.Types.ObjectId(),
  new mongoose.Types.ObjectId(),
  new mongoose.Types.ObjectId(),
];
const {
  createComplaint,
  adminUpdate,
  getImages,
  getComplaintById,
  contactBusiness,
  postChatMessage,
  suspendStoreFromComplaint,
} = require('../controllers/complaint.controller');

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

test('admin update with rejected sets resolvedAt and notifies customer', async t => {
  const complaint = {
    status: 'in_review', adminNote: '', customer: CUST, complaintId: 'CMP-2', business: { storeName: 'Shop' },
    save: t.mock.fn(async function () { return this; }),
  };
  t.mock.method(Complaint, 'findById', () => ({ populate: async () => complaint }));
  const saved = [];
  t.mock.method(Notification.prototype, 'save', async function () { saved.push(this.recipientModel); return this; });

  const res = response();
  await adminUpdate({ params: { complaintId: 'c2' }, body: { status: 'rejected', adminNote: 'Insufficient evidence' } }, res);
  await new Promise(r => setImmediate(r));
  assert.equal(res.code, 200);
  assert.equal(complaint.status, 'rejected');
  assert.ok(complaint.resolvedAt instanceof Date);
  assert.deepEqual(saved, ['Customer']);
});

test('business owner cannot view complaint detail or screenshots until contacted, and customer contact is masked', async t => {
  const mkChain = (doc) => ({
    populate() { return this; },
    lean: async () => doc,
  });

  // 1) Not contacted -> 404 for detail and images
  t.mock.method(Complaint, 'findById', () => mkChain({
    _id: 'c1',
    customer: { _id: CUST, fullName: 'Ali Khan', email: 'ali@example.com', phone: '03001234567' },
    business: { _id: BIZ, storeName: 'Shop', owner: OWNER },
    businessContacted: false,
    businessChat: [{ senderRole: 'super_admin', message: 'hi' }],
  }));
  let res = response();
  await getComplaintById({ params: { complaintId: 'c1' }, user: { role: 'business_admin', userId: String(OWNER), businessId: String(BIZ) } }, res);
  assert.equal(res.code, 404);

  t.mock.method(Complaint, 'findById', () => ({ select: () => lean({ customer: CUST, business: BIZ, businessContacted: false, images: [PNG] }) }));
  res = response();
  await getImages({ params: { complaintId: 'c1' }, user: { role: 'business_admin', userId: String(OWNER), businessId: String(BIZ) } }, res);
  assert.equal(res.code, 404);

  // 2) Contacted -> 200 for business owner, email/phone masked
  t.mock.method(Complaint, 'findById', () => mkChain({
    _id: 'c1',
    customer: { _id: CUST, fullName: 'Ali Khan', email: 'ali@example.com', phone: '03001234567' },
    business: { _id: BIZ, storeName: 'Shop', owner: OWNER },
    businessContacted: true,
    businessChat: [{ senderRole: 'super_admin', message: 'Please explain' }],
  }));
  res = response();
  await getComplaintById({ params: { complaintId: 'c1' }, user: { role: 'business_admin', userId: String(OWNER), businessId: String(BIZ) } }, res);
  assert.equal(res.code, 200);
  assert.equal(res.body.data.customer.fullName, 'Ali K.');
  assert.equal(res.body.data.customer.email, undefined);
  assert.equal(res.body.data.customer.phone, undefined);

  // 3) Contacted -> 200 for business owner images
  t.mock.method(Complaint, 'findById', () => ({ select: () => lean({ customer: CUST, business: BIZ, businessContacted: true, images: [PNG] }) }));
  res = response();
  await getImages({ params: { complaintId: 'c1' }, user: { role: 'business_admin', userId: String(OWNER), businessId: String(BIZ) } }, res);
  assert.equal(res.code, 200);
  assert.deepEqual(res.body.data.images, [PNG]);

  // 4) Customer detail hides businessChat
  t.mock.method(Complaint, 'findById', () => mkChain({
    _id: 'c1',
    customer: { _id: CUST, fullName: 'Ali Khan' },
    business: { _id: BIZ, storeName: 'Shop', owner: OWNER },
    businessContacted: true,
    businessChat: [{ senderRole: 'super_admin', message: 'Internal' }],
  }));
  res = response();
  await getComplaintById({ params: { complaintId: 'c1' }, user: { role: 'customer', userId: String(CUST) } }, res);
  assert.equal(res.code, 200);
  assert.equal(res.body.data.businessChat, undefined);
  assert.equal(res.body.data.businessContacted, undefined);
});

test('contactBusiness enables visibility, moves open to in_review, notifies and emails owner', async t => {
  const complaint = {
    _id: 'c1',
    complaintId: 'CMP-100',
    subject: 'Overcharging',
    status: 'open',
    business: BIZ,
    businessContacted: false,
    businessChat: [],
    save: t.mock.fn(async function () { return this; }),
  };
  t.mock.method(Complaint, 'findById', async () => complaint);
  t.mock.method(Business, 'findById', () => ({ select: () => lean({ _id: BIZ, storeName: 'Shop', owner: OWNER }) }));
  t.mock.method(BusinessOwner, 'findById', () => ({ select: () => lean({ _id: OWNER, fullName: 'Bilal', email: 'owner@example.com' }) }));
  const notifs = [];
  t.mock.method(Notification.prototype, 'save', async function () { notifs.push(this); return this; });
  const mailMock = t.mock.method(mailer, 'sendMail', async () => ({ messageId: 'm1' }));

  const res = response();
  await contactBusiness({ params: { complaintId: 'c1' }, body: { message: 'Please respond about this order.' } }, res);

  assert.equal(res.code, 200);
  assert.equal(complaint.businessContacted, true);
  assert.ok(complaint.businessContactedAt instanceof Date);
  assert.equal(complaint.status, 'in_review');
  assert.equal(complaint.businessChat.length, 1);
  assert.equal(complaint.businessChat[0].senderRole, 'super_admin');
  assert.equal(notifs.length, 1);
  assert.equal(notifs[0].recipientModel, 'BusinessOwner');
  assert.equal(mailMock.mock.callCount(), 1);
  assert.equal(mailMock.mock.calls[0].arguments[0], 'owner@example.com');
});

test('postChatMessage as business_admin appends reply and notifies admins', async t => {
  const complaint = {
    _id: 'c1',
    complaintId: 'CMP-100',
    business: BIZ,
    businessContacted: true,
    businessChat: [],
    save: t.mock.fn(async function () { return this; }),
  };
  t.mock.method(Complaint, 'findById', async () => complaint);
  t.mock.method(Business, 'findById', () => ({ select: () => lean({ _id: BIZ, storeName: 'Shop' }) }));
  t.mock.method(Admin, 'find', () => ({ select: () => lean([{ _id: A1 }]) }));
  const notifs = [];
  t.mock.method(Notification.prototype, 'save', async function () { notifs.push(this); return this; });

  const res = response();
  await postChatMessage({
    params: { complaintId: 'c1' },
    user: { role: 'business_admin', userId: String(OWNER), businessId: String(BIZ) },
    body: { message: 'We refunded the customer.' },
  }, res);

  assert.equal(res.code, 201);
  assert.equal(complaint.businessChat.length, 1);
  assert.equal(complaint.businessChat[0].senderRole, 'business_admin');
  assert.equal(notifs.length, 1);
  assert.equal(notifs[0].recipientModel, 'Admin');
});

test('suspendStoreFromComplaint deactivates store, resolves complaint, notifies and emails owner', async t => {
  const complaint = {
    _id: 'c1',
    complaintId: 'CMP-200',
    customer: CUST,
    business: BIZ,
    status: 'in_review',
    storeSuspendedByComplaint: false,
    save: t.mock.fn(async function () { return this; }),
  };
  const business = {
    _id: BIZ,
    storeName: 'Bad Store',
    owner: OWNER,
    isActive: true,
    save: t.mock.fn(async function () { return this; }),
  };
  t.mock.method(Complaint, 'findById', async () => complaint);
  t.mock.method(Business, 'findById', async () => business);
  t.mock.method(BusinessOwner, 'findById', () => ({ select: () => lean({ _id: OWNER, fullName: 'Bilal', email: 'owner@example.com' }) }));
  const notifs = [];
  t.mock.method(Notification.prototype, 'save', async function () { notifs.push(this.recipientModel); return this; });
  const mailMock = t.mock.method(mailer, 'sendMail', async () => ({ messageId: 'm2' }));

  const res = response();
  await suspendStoreFromComplaint({
    params: { complaintId: 'c1' },
    body: { reason: 'Repeated fraud reports', adminNote: 'Store suspended.' },
  }, res);
  await new Promise(r => setImmediate(r));

  assert.equal(res.code, 200);
  assert.equal(business.isActive, false);
  assert.equal(complaint.storeSuspendedByComplaint, true);
  assert.equal(complaint.status, 'resolved');
  assert.equal(complaint.adminNote, 'Store suspended.');
  assert.equal(mailMock.mock.callCount(), 1);
  assert.deepEqual(notifs.sort(), ['BusinessOwner', 'Customer']);
});
