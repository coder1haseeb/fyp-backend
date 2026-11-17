const mongoose = require('mongoose');
const Customer = require('../models/Customer');
const Interaction = require('../models/Interaction');
const Impression = require('../models/RecommendationImpression');
const Product = require('../models/Product');
const recommendations = require('../utils/personalizedRecommendations');
const { success, error } = require('../utils/ApiResponse');

const days = 90;
const cutoff = () => new Date(Date.now() - days * 86400000);
const emptyCounts = () => ({ views: 0, searches: 0, cartAdditions: 0, purchases: 0 });
const fields = { view: 'views', search: 'searches', add_to_cart: 'cartAdditions', purchase: 'purchases' };
const sumCounts = rows => rows.reduce((result, row) => {
  if (fields[row._id]) result[fields[row._id]] = row.count;
  return result;
}, emptyCounts());

async function getOverview(req, res) {
  try {
    const since = cutoff();
    const page = Number(req.query.page || 1), pageSize = 20;
    const term = (req.query.search || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = term ? { $or: [{ fullName: { $regex: term, $options: 'i' } }, { email: { $regex: term, $options: 'i' } }] } : {};
    const [total, users, activity, requests] = await Promise.all([
      Customer.countDocuments(match),
      Customer.find(match).select('fullName email city isActive').sort({ fullName: 1, _id: 1 }).skip((page - 1) * pageSize).limit(pageSize).lean(),
      Interaction.aggregate([
        { $match: { createdAt: { $gte: since } } },
        { $facet: { counts: [{ $group: { _id: '$interactionType', count: { $sum: 1 } } }],
          users: [{ $group: { _id: '$customer' } }, { $count: 'count' }] } },
      ]),
      Impression.aggregate([{ $match: { createdAt: { $gte: since } } },
        { $group: { _id: '$requestId' } }, { $count: 'count' }]),
    ]);
    const ids = users.map(user => user._id);
    const perUser = ids.length ? await Interaction.aggregate([
      { $match: { customer: { $in: ids }, createdAt: { $gte: since } } },
      { $group: { _id: { customer: '$customer', type: '$interactionType' }, count: { $sum: 1 }, lastActivity: { $max: '$createdAt' } } },
    ]) : [];
    const stats = new Map();
    for (const row of perUser) {
      const id = String(row._id.customer);
      if (!stats.has(id)) stats.set(id, { ...emptyCounts(), lastActivity: null });
      const entry = stats.get(id);
      if (fields[row._id.type]) entry[fields[row._id.type]] = row.count;
      if (!entry.lastActivity || row.lastActivity > entry.lastActivity) entry.lastActivity = row.lastActivity;
    }
    return success(res, 200, 'Customer recommendation overview', {
      days, summary: { ...sumCounts(activity[0]?.counts || []), usersWithActivity: activity[0]?.users?.[0]?.count || 0,
        recommendationRequests: requests[0]?.count || 0 },
      users: users.map(user => ({ ...user, stats: stats.get(String(user._id)) || { ...emptyCounts(), lastActivity: null } })),
      pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
    });
  } catch (err) {
    console.error('Personalization overview error:', err);
    return error(res, 500, 'Could not load customer recommendation stats', 'PERSONALIZATION_STATS_ERROR');
  }
}

function describeCandidate(candidate, events, categories) {
  const id = String(candidate.product._id);
  const own = events.filter(event => String(event.product) === id);
  const reasons = [];
  if (candidate.recentCartInterest > 0) reasons.push('Recently added to cart — prioritized');
  else if (own.some(event => event.interactionType === 'add_to_cart')) reasons.push('Previously added to cart');
  if (own.some(event => event.interactionType === 'view')) reasons.push('Previously viewed');
  if (categories.has(candidate.product.category?.trim().toLowerCase())) reasons.push('Matches a category this customer explored');
  if (candidate.features?.[0] > 0) reasons.push('Similar to browsing or search interests');
  if (!reasons.length) reasons.push(events.length ? 'Related to recorded interests' : 'General suggestion — no recorded interests yet');
  return reasons;
}

async function getCustomer(req, res) {
  try {
    const customer = await Customer.findById(req.params.customerId).select('fullName email city isActive').lean();
    if (!customer) return error(res, 404, 'Customer not found', 'NOT_FOUND');
    const since = cutoff();
    const customerId = new mongoose.Types.ObjectId(req.params.customerId);
    const [ranking, counts, recent, requests] = await Promise.all([
      recommendations.getPersonalizedRanking(customer._id),
      Interaction.aggregate([{ $match: { customer: customerId, createdAt: { $gte: since } } }, { $group: { _id: '$interactionType', count: { $sum: 1 } } }]),
      Interaction.find({ customer: customer._id, createdAt: { $gte: since } }).sort({ createdAt: -1 }).limit(30)
        .select('product interactionType searchQuery createdAt').populate({ path: 'product', select: 'name category business', populate: { path: 'business', select: 'storeName' } }).lean(),
      Impression.aggregate([{ $match: { customer: customerId, createdAt: { $gte: since } } }, { $group: { _id: '$requestId' } }, { $count: 'count' }]),
    ]);
    const ids = [...new Set(ranking.ownInteractions.filter(event => event.product).map(event => String(event.product)))];
    const products = ids.length ? await Product.find({ _id: { $in: ids } }).select('category business').populate('business', 'storeName').lean() : [];
    const byId = new Map(products.map(product => [String(product._id), product]));
    const categories = new Map(), stores = new Map();
    const weights = { view: 1, add_to_cart: 3, purchase: 6 };
    for (const event of ranking.ownInteractions) {
      const product = byId.get(String(event.product));
      if (!product || !weights[event.interactionType]) continue;
      const category = product.category?.trim();
      if (category) categories.set(category.toLowerCase(), { name: category, score: (categories.get(category.toLowerCase())?.score || 0) + weights[event.interactionType] });
      if (product.business) {
        const id = String(product.business._id);
        stores.set(id, { name: product.business.storeName, score: (stores.get(id)?.score || 0) + weights[event.interactionType] });
      }
    }
    const top = map => [...map.values()].sort((a, b) => b.score - a.score).slice(0, 5);
    return success(res, 200, 'Read-only customer recommendation preview', {
      customer, days, stats: { ...sumCounts(counts), recommendationRequests: requests[0]?.count || 0 },
      preferences: { categories: top(categories), stores: top(stores), basedOnEvents: ranking.ownInteractions.length },
      recentActivity: recent.map(event => ({ id: event._id, type: event.interactionType, query: event.searchQuery,
        product: event.product?.name || (event.interactionType === 'search' ? null : 'Unavailable product'), store: event.product?.business?.storeName, at: event.createdAt })),
      preview: { model: ranking.model, total: ranking.candidates.length, generatedAt: new Date(),
        products: ranking.candidates.slice(0, 30).map((candidate, i) => ({ rank: i + 1, id: candidate.product._id,
          name: candidate.product.name, store: candidate.product.business?.storeName, category: candidate.product.category,
          price: candidate.product.price, reasons: describeCandidate(candidate, ranking.ownInteractions, categories) })) },
    });
  } catch (err) {
    console.error('Personalization preview error:', err);
    return error(res, 500, 'Could not load this customer’s recommendations', 'PERSONALIZATION_PREVIEW_ERROR');
  }
}

module.exports = { getOverview, getCustomer };
