const mongoose = require('mongoose');
const crypto = require('crypto');
const Product = require('../models/Product');
const Business = require('../models/Business');
const Interaction = require('../models/Interaction');
const RecommendationImpression = require('../models/RecommendationImpression');
const { similarProducts } = require('../utils/recommendationEngine');
const { getPersonalizedRanking } = require('../utils/personalizedRecommendations');
const { success, error } = require('../utils/ApiResponse');

const visibleCatalogue = async () => {
  const products = await Product.find({ status: 'active', stockQty: { $gt: 0 } })
    .sort({ createdAt: -1 }).limit(1000)
    .populate({ path: 'business', match: { approvalStatus: 'approved', isActive: true }, select: 'storeName city logo' })
    .lean();
  return products.filter(product => product.business);
};

const getRecommendations = async (req, res) => {
  try {
    const limit = Number(req.query.limit || 10);
    const offset = Number(req.query.offset || 0);
    const ranking = await getPersonalizedRanking(req.user.userId);
    const shown = ranking.candidates.slice(offset, offset + limit);
    const requestId = crypto.randomUUID();
    try {
      if (shown.length) await RecommendationImpression.insertMany(shown.map((entry, position) => ({
        requestId,
        customer: req.user.userId,
        product: entry.product._id,
        position: offset + position,
        features: entry.features,
        baselineScore: entry.score,
        model: ranking.model,
      })));
    } catch (err) {
      console.warn('Could not record recommendation impressions:', err.message);
    }
    return success(res, 200, 'Recommendations retrieved', {
      products: shown.map(entry => entry.product), count: shown.length,
      recommendationMode: ranking.ownInteractions.length ? 'personalized' : 'popular',
      pagination: { offset, limit, total: ranking.candidates.length,
        nextOffset: offset + shown.length, hasMore: offset + shown.length < ranking.candidates.length },
    });
  } catch (err) {
    console.error('Get recommendations error:', err);
    return error(res, 500, 'Error retrieving recommendations', 'REC_ERROR');
  }
};

const getSimilarProducts = async (req, res) => {
  try {
    const { productId } = req.params;
    if (!mongoose.isValidObjectId(productId)) return error(res, 404, 'Product not found', 'NOT_FOUND');
    const [source, products] = await Promise.all([
      Product.findById(productId).populate({ path: 'business', match: { approvalStatus: 'approved', isActive: true }, select: 'storeName city logo' }).lean(),
      visibleCatalogue(),
    ]);
    if (!source || source.status !== 'active' || !source.business) {
      return error(res, 404, 'Product not found', 'NOT_FOUND');
    }
    const ranked = similarProducts(products, source, Number(req.query.limit || 5));
    return success(res, 200, 'Similar products retrieved', { products: ranked, count: ranked.length });
  } catch (err) {
    console.error('Get similar products error:', err);
    return error(res, 500, 'Error retrieving similar products', 'SIMILAR_ERROR');
  }
};

const logInteraction = async (req, res) => {
  try {
    const { productId } = req.body;
    if (!mongoose.isValidObjectId(productId)) return error(res, 404, 'Product not found', 'NOT_FOUND');
    const product = await Product.findById(productId).select('status business');
    if (!product || product.status !== 'active') return error(res, 404, 'Product not found', 'NOT_FOUND');
    const visibleBusiness = await Business.exists({ _id: product.business, approvalStatus: 'approved', isActive: true });
    if (!visibleBusiness) return error(res, 404, 'Product not found', 'NOT_FOUND');
    const recentView = await Interaction.exists({ customer: req.user.userId, product: productId,
      interactionType: 'view', createdAt: { $gte: new Date(Date.now() - 5 * 60000) } });
    if (recentView) return success(res, 200, 'View already recorded', {});
    await Interaction.create({ customer: req.user.userId, product: productId, interactionType: 'view' });
    return success(res, 201, 'View recorded', {});
  } catch (err) {
    console.error('Log interaction error:', err);
    return error(res, 500, 'Error logging interaction', 'LOG_ERROR');
  }
};

const logSearch = async (req, res) => {
  try {
    const searchQuery = req.body.query.trim().toLowerCase();
    const recent = await Interaction.exists({ customer: req.user.userId, interactionType: 'search', searchQuery,
      createdAt: { $gte: new Date(Date.now() - 5 * 60000) } });
    if (!recent) await Interaction.create({ customer: req.user.userId, interactionType: 'search', searchQuery });
    return success(res, 201, 'Search recorded', {});
  } catch (err) {
    return error(res, 500, 'Could not record search', 'SEARCH_LOG_ERROR');
  }
};

module.exports = { getRecommendations, getSimilarProducts, logInteraction, logSearch };
