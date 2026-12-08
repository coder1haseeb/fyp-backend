const bcrypt = require('bcryptjs');
const Customer = require('../models/Customer');
const BusinessOwner = require('../models/BusinessOwner');
const Business = require('../models/Business');
const { success, error } = require('../utils/ApiResponse');

exports.resetPassword = async (req, res, next) => {
  try {
    let account;
    if (req.params.businessId) {
      const store = await Business.findById(req.params.businessId).select('owner');
      if (!store) return error(res, 404, 'Store not found', 'NOT_FOUND');
      account = await BusinessOwner.findById(store.owner);
    } else {
      account = await Customer.findById(req.params.userId) || await BusinessOwner.findById(req.params.userId);
    }
    if (!account) return error(res, 404, 'Account not found', 'NOT_FOUND');
    account.passwordHash = await bcrypt.hash(req.body.password, 12);
    account.otpCode = undefined;
    account.otpExpiry = undefined;
    await account.save();
    return success(res, 200, 'Password reset successfully');
  } catch (err) { next(err); }
};
