const Product = require('../models/Product');
const Customer = require('../models/Customer');
const Interaction = require('../models/Interaction');
const { rankProducts } = require('./recommendationEngine');
const { rankWithLearnedModel } = require('./learnedRecommendationRanker');

// Read-only ranking shared by customer requests and admin previews.
async function getPersonalizedRanking(customerId) {
  const since = new Date(Date.now() - 90 * 86400000);
  const [catalogue, peers, ownInteractions, customer] = await Promise.all([
    Product.find({ status: 'active', stockQty: { $gt: 0 } }).sort({ createdAt: -1 }).limit(1000)
      .populate({ path: 'business', match: { approvalStatus: 'approved', isActive: true }, select: 'storeName city logo' }).lean(),
    Interaction.find({ customer: { $ne: customerId }, createdAt: { $gte: since } }).sort({ createdAt: -1 }).limit(5000).lean(),
    Interaction.find({ customer: customerId, createdAt: { $gte: since } }).sort({ createdAt: -1 }).limit(1000).lean(),
    Customer.findById(customerId).select('city').lean(),
  ]);
  const products = catalogue.filter(product => product.business);
  const ids = [...new Set(ownInteractions.filter(event => event.product).map(event => String(event.product)))];
  const historyProducts = ids.length ? await Product.find({ _id: { $in: ids } }).select('name category description').lean() : [];
  const candidates = rankProducts({ products, historyProducts, interactions: [...ownInteractions, ...peers],
    customerId, customerCity: customer?.city || '', limit: products.length, withScores: true });
  return { ...rankWithLearnedModel(candidates), ownInteractions };
}

module.exports = { getPersonalizedRanking };
