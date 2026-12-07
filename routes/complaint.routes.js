const express = require('express');
const { body, query, param } = require('express-validator');
const router = express.Router();

const complaintController = require('../controllers/complaint.controller');
const Complaint = require('../models/Complaint');
const auth = require('../middleware/auth');
const authorize = require('../middleware/authorize');
const validate = require('../middleware/validate');

router.use(auth, authorize('customer'));

router.post(
  '/',
  [
    body('businessId').isMongoId().withMessage('A valid store is required'),
    body('orderId').optional({ values: 'falsy' }).isMongoId().withMessage('Invalid order'),
    body('category').optional().isIn(Complaint.CATEGORIES).withMessage('Invalid category'),
    body('subject').isString().bail().trim().isLength({ min: 3, max: 120 }).withMessage('Subject must be 3-120 characters'),
    body('images').optional().isArray({ max: 3 }).withMessage('Attach at most 3 screenshots'),
    body('description').isString().bail().trim().isLength({ min: 10, max: 2000 }).withMessage('Description must be 10-2000 characters'),
  ],
  validate,
  complaintController.createComplaint
);

router.get(
  '/',
  [
    query('status').optional().isIn(Complaint.STATUSES).withMessage('Invalid status'),
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 50 }),
  ],
  validate,
  complaintController.getMyComplaints
);

router.get('/store/:businessId/orders', [param('businessId').isMongoId()], validate, complaintController.getStoreOrders);
router.get('/:complaintId/images', [param('complaintId').isMongoId()], validate, complaintController.getImages);
router.get('/:complaintId', [param('complaintId').isMongoId()], validate, complaintController.getComplaintById);

module.exports = router;
