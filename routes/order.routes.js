const express = require('express');
const { body, param, query } = require('express-validator');
const router = express.Router();

const orderController = require('../controllers/order.controller');
const auth = require('../middleware/auth');
const authorize = require('../middleware/authorize');
const validate = require('../middleware/validate');
const bankTransfer = require('../controllers/bankTransfer.controller');

// All routes require customer auth
router.use(auth, authorize('customer'));

// Place order
router.post(
  '/',
  [
    body('businessId').optional().isMongoId().withMessage('Invalid store selection'),
    body('deliveryAddress').notEmpty().withMessage('Delivery address is required'),
    body('deliveryAddress.street').notEmpty().withMessage('Street is required'),
    body('deliveryAddress.city').notEmpty().withMessage('City is required'),
    body('contact.fullName').trim().notEmpty().withMessage('Contact name is required'),
    body('contact.email').isEmail().withMessage('Valid contact email is required'),
    body('contact.phone').matches(/^[0-9]{10,}$/).withMessage('Valid contact phone is required'),
    body('notes').optional().isString().withMessage('Notes must be text').bail().trim().isLength({ max: 1000 }).withMessage('Order notes must be 1000 characters or fewer'),
    body('paymentMethod').isIn(['jazzcash', 'easypaisa', 'rapidgateway', 'safepay', 'cod', 'pay_at_store', 'bank_transfer']).withMessage('Invalid payment method'),
  ],
  validate,
  orderController.placeOrder
);

// Get orders
router.get(
  '/',
  [
    query('status')
      .optional()
      .isIn(['pending', 'confirmed', 'processing', 'ready', 'delivered', 'return_requested', 'returned', 'cancelled'])
      .withMessage('Invalid status'),
    query('page').optional().isInt({ min: 1 }).withMessage('Page must be positive'),
    query('limit').optional().isInt({ min: 1, max: 50 }).withMessage('Limit must be 1-50'),
  ],
  validate,
  orderController.getOrders
);

// Get order by ID
router.get(
  '/:orderId',
  [param('orderId').notEmpty().withMessage('Order ID is required')],
  validate,
  orderController.getOrderById
);

router.post('/:orderId/payment-proof', [param('orderId').isMongoId()], validate, bankTransfer.uploadProof);
router.get('/:orderId/payment-proof', [param('orderId').isMongoId()], validate, bankTransfer.getCustomerProof);

// Cancel order
router.put(
  '/:orderId/cancel',
  [param('orderId').notEmpty().withMessage('Order ID is required')],
  validate,
  orderController.cancelOrder
);

module.exports = router;
