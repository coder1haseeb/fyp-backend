const express = require('express');
const { param, body, query } = require('express-validator');
const router = express.Router();

const adminController = require('../controllers/admin.controller');
const auth = require('../middleware/auth');
const authorize = require('../middleware/authorize');
const validate = require('../middleware/validate');
const recommendationTraining = require('../utils/recommendationTraining');
const adminRecommendation = require('../controllers/adminRecommendation.controller');
const personalization = require('../controllers/adminPersonalization.controller');
const adminPassword = require('../controllers/adminPassword.controller');

// All routes require super_admin auth
router.use(auth, authorize('super_admin'));

for (const [path, id] of [['users/:userId/password', 'userId'], ['businesses/:businessId/password', 'businessId']]) {
  router.put(`/${path}`, [
    param(id).isMongoId(),
    body('password').isString().bail().isLength({ min: 6, max: 72 })
      .withMessage('Password must be 6–72 characters')
      .custom(value => Buffer.byteLength(value, 'utf8') <= 72)
      .withMessage('Password must not exceed 72 bytes'),
  ], validate, adminPassword.resetPassword);
}

// Dashboard
router.get('/dashboard', adminController.getDashboard);
router.get('/recommendations/customers', [query('page').optional().isInt({ min: 1 }),
  query('search').optional().isString().bail().isLength({ max: 160 })], validate, personalization.getOverview);
router.get('/recommendations/customers/:customerId', [param('customerId').isMongoId()], validate, personalization.getCustomer);
router.get('/recommendations/training', (req, res) => res.json({ success: true, data: recommendationTraining.status() }));
router.get('/recommendations/insights', [
  query('page').optional().isInt({ min: 1 }),
  query('view').optional().isIn(['all', 'eligible', 'pending']),
  query('requestId').optional().isString().isLength({ min: 1, max: 100 }),
], validate, adminRecommendation.getInsights);
router.post('/recommendations/train', (req, res) => {
  const result = recommendationTraining.start();
  return res.status(result.started ? 202 : 409).json({ success: result.started, data: result.status,
    message: result.started ? 'Recommendation training started.' : 'Recommendation training is already running.' });
});

// Complaints
const Complaint = require('../models/Complaint');
const complaintController = require('../controllers/complaint.controller');
router.get('/complaints', [
  query('status').optional().isIn(Complaint.STATUSES),
  query('businessId').optional().isMongoId(),
  query('page').optional().isInt({ min: 1 }),
  query('limit').optional().isInt({ min: 1, max: 50 }),
], validate, complaintController.adminList);
router.get('/complaints/:complaintId', [param('complaintId').isMongoId()], validate, complaintController.getComplaintById);
router.get('/complaints/:complaintId/images', [param('complaintId').isMongoId()], validate, complaintController.getImages);
router.put('/complaints/:complaintId', [
  param('complaintId').isMongoId(),
  body('status').optional().isIn(Complaint.STATUSES),
  body('adminNote').optional().isString().isLength({ max: 2000 }),
], validate, complaintController.adminUpdate);
router.post('/complaints/:complaintId/contact-business', [
  param('complaintId').isMongoId(),
  body('message').isString().bail().trim().isLength({ min: 3, max: 2000 }).withMessage('Message must be 3-2000 characters'),
], validate, complaintController.contactBusiness);
router.post('/complaints/:complaintId/messages', [
  param('complaintId').isMongoId(),
  body('message').isString().bail().trim().isLength({ min: 1, max: 2000 }).withMessage('Message must be 1-2000 characters'),
], validate, complaintController.postChatMessage);
router.post('/complaints/:complaintId/suspend-store', [
  param('complaintId').isMongoId(),
  body('reason').optional().isString().isLength({ max: 1000 }),
  body('adminNote').optional().isString().isLength({ max: 2000 }),
  body('markResolved').optional().isBoolean(),
], validate, complaintController.suspendStoreFromComplaint);

// Business management
router.get(
  '/businesses',
  [
    query('approvalStatus').optional().isIn(['pending', 'approved', 'rejected']).withMessage('Invalid status'),
    query('lowRating').optional().isBoolean(),
    query('page').optional().isInt({ min: 1 }).withMessage('Page must be positive'),
    query('limit').optional().isInt({ min: 1, max: 50 }).withMessage('Limit must be 1-50'),
  ],
  validate,
  adminController.getBusinesses
);

router.get(
  '/businesses/:businessId',
  [param('businessId').notEmpty().withMessage('Business ID is required')],
  validate,
  adminController.getBusinessById
);

router.put(
  '/businesses/:businessId/decision',
  [
    param('businessId').notEmpty().withMessage('Business ID is required'),
    body('decision').isIn(['approved', 'rejected']).withMessage('Decision must be approved or rejected'),
    body('rejectionReason').optional().isString().withMessage('Reason must be string'),
  ],
  validate,
  adminController.decideOnBusiness
);


const editableText = (field, max = 200) => body(field).optional().isString().bail().trim().notEmpty().isLength({ max });
router.put('/businesses/:businessId', [
  param('businessId').isMongoId(), editableText('storeName'), editableText('address', 500),
  editableText('city'), body('description').optional().isString().isLength({ max: 5000 }),
  body('phone').optional().isString().matches(/^[0-9]{10,}$/), body('isActive').optional().isBoolean({ strict: true }),
], validate, adminController.updateBusiness);
router.delete('/businesses/:businessId', [param('businessId').isMongoId()], validate, adminController.deleteBusiness);
router.put('/users/:userId', [
  param('userId').isMongoId(), editableText('fullName'), editableText('city'),
  body('email').optional().isString().bail().trim().isEmail().bail().toLowerCase(),
  body('phone').optional().isString().matches(/^[0-9]{10,}$/),
], validate, adminController.updateUser);

// User management
router.get(
  '/users',
  [
    query('role').optional().isIn(['customer', 'business_admin']).withMessage('Invalid role'),
    query('status').optional().isIn(['active', 'suspended']).withMessage('Invalid status'),
    query('page').optional().isInt({ min: 1 }).withMessage('Page must be positive'),
    query('limit').optional().isInt({ min: 1, max: 50 }).withMessage('Limit must be 1-50'),
  ],
  validate,
  adminController.getUsers
);

router.put(
  '/users/:userId/suspend',
  [param('userId').isMongoId().withMessage('Invalid user ID')],
  validate,
  adminController.suspendUser
);

router.put(
  '/users/:userId/activate',
  [param('userId').isMongoId().withMessage('Invalid user ID')],
  validate,
  adminController.activateUser
);

router.delete(
  '/users/:userId',
  [param('userId').isMongoId().withMessage('Invalid user ID')],
  validate,
  adminController.deleteUser
);

module.exports = router;
