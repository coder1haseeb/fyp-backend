const express = require('express');
const { param, body, query } = require('express-validator');
const router = express.Router();

const recommendationController = require('../controllers/recommendation.controller');
const auth = require('../middleware/auth');
const authorize = require('../middleware/authorize');
const validate = require('../middleware/validate');

// All routes require customer auth
router.use(auth, authorize('customer'));

// Get recommendations
router.get(
  '/',
  [query('limit').optional().isInt({ min: 1, max: 50 }).withMessage('Limit must be 1-50'),
    query('offset').optional().isInt({ min: 0, max: 1000 }).withMessage('Invalid recommendation offset')],
  validate,
  recommendationController.getRecommendations
);

// Get similar products
router.get(
  '/similar/:productId',
  [
    param('productId').notEmpty().withMessage('Product ID is required'),
    query('limit').optional().isInt({ min: 1, max: 50 }).withMessage('Limit must be 1-50'),
  ],
  validate,
  recommendationController.getSimilarProducts
);

// Log interaction
router.post('/search', [body('query').isString().bail().trim().isLength({ min: 2, max: 160 })], validate, recommendationController.logSearch);

router.post(
  '/interaction',
  [
    body('productId').notEmpty().withMessage('Product ID is required'),
    body('interactionType')
      .equals('view')
      .withMessage('Only product views can be logged from the browser'),
  ],
  validate,
  recommendationController.logInteraction
);

module.exports = router;
