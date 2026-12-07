const express = require('express');
const { body, query, param } = require('express-validator');
const router = express.Router();

const ratingController = require('../controllers/rating.controller');
const auth = require('../middleware/auth');
const authorize = require('../middleware/authorize');
const validate = require('../middleware/validate');

const paging = [query('page').optional().isInt({ min: 1 }), query('limit').optional().isInt({ min: 1, max: 50 })];

// Public: anyone can read reviews
router.get('/store/:businessId', [param('businessId').isMongoId(), ...paging], validate, ratingController.getStoreRatings);
router.get('/product/:productId', [param('productId').isMongoId(), ...paging], validate, ratingController.getProductRatings);

// Customer
router.get('/eligibility', auth, authorize('customer'), [query('businessId').isMongoId()], validate, ratingController.getEligibility);
router.post(
  '/', auth, authorize('customer'),
  [
    body('businessId').isMongoId().withMessage('A valid store is required'),
    body('productId').optional({ values: 'falsy' }).isMongoId().withMessage('Invalid product'),
    body('stars').isInt({ min: 1, max: 5 }).withMessage('Rating must be 1 to 5 stars').toInt(),
    body('comment').optional().isString().bail().trim().isLength({ max: 1000 }).withMessage('Comment must be at most 1000 characters'),
  ],
  validate,
  ratingController.submitRating
);

// Author or super admin
router.delete('/:ratingId', auth, authorize('customer', 'super_admin'), [param('ratingId').isMongoId()], validate, ratingController.deleteRating);

module.exports = router;
