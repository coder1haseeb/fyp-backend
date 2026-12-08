const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const Customer = require('../models/Customer');
const BusinessOwner = require('../models/BusinessOwner');
const Business = require('../models/Business');
const { resetPassword } = require('../controllers/adminPassword.controller');
const response = () => ({ status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } });

test('customer reset hashes the password and clears pending reset codes without returning credentials', async t => {
  const account = { otpCode: 'old', otpExpiry: new Date(), save: t.mock.fn(async () => {}) };
  t.mock.method(Customer, 'findById', async () => account);
  const res = response();
  await resetPassword({ params: { userId: 'customer' }, body: { password: 'Example123!' } }, res, err => { throw err; });
  assert.equal(res.code, 200);
  assert.equal(await bcrypt.compare('Example123!', account.passwordHash), true);
  assert.equal(account.otpCode, undefined);
  assert.equal(account.otpExpiry, undefined);
  assert.equal(account.save.mock.callCount(), 1);
  assert.equal(res.body.data, null);
});

test('store reset changes the store owner account', async t => {
  const account = { save: t.mock.fn(async () => {}) };
  t.mock.method(Business, 'findById', () => ({ select: async () => ({ owner: 'owner-id' }) }));
  t.mock.method(BusinessOwner, 'findById', async id => { assert.equal(id, 'owner-id'); return account; });
  const res = response();
  await resetPassword({ params: { businessId: 'store' }, body: { password: 'Example123!' } }, res, err => { throw err; });
  assert.equal(res.code, 200);
  assert.equal(await bcrypt.compare('Example123!', account.passwordHash), true);
});

test('unknown accounts cannot be reset', async t => {
  t.mock.method(Customer, 'findById', async () => null);
  t.mock.method(BusinessOwner, 'findById', async () => null);
  const res = response();
  await resetPassword({ params: { userId: 'missing' }, body: { password: 'Example123!' } }, res, err => { throw err; });
  assert.equal(res.code, 404);
});

test('reset routes reject invalid passwords and malformed IDs', async () => {
  const router = require('../routes/admin.routes');
  const { validationResult } = require('express-validator');
  for (const route of router.stack.filter(layer => layer.route?.path.endsWith('/password'))) {
    for (const password of ['', 'short', 'a'.repeat(73), 'é'.repeat(40), 123456]) {
      const req = { params: { userId: '507f1f77bcf86cd799439011', businessId: '507f1f77bcf86cd799439011' }, body: { password } };
      for (const layer of route.route.stack) if (layer.handle.run) await layer.handle.run(req);
      assert.equal(validationResult(req).isEmpty(), false);
    }
    const req = { params: { userId: 'invalid', businessId: 'invalid' }, body: { password: 'Example123!' } };
    for (const layer of route.route.stack) if (layer.handle.run) await layer.handle.run(req);
    assert.equal(validationResult(req).isEmpty(), false);
  }
});
