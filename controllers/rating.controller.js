const mongoose = require('mongoose');
const Rating = require('../models/Rating');
const Business = require('../models/Business');
const Product = require('../models/Product');
const Order = require('../models/Order');
const Admin = require('../models/Admin');
const { success, error } = require('../utils/ApiResponse');
const createNotification = require('../utils/createNotification');

const LOW_RATING_THRESHOLD = 2;

// An order qualifies when it was delivered, or it was paid and not cancelled.
const qualifyingOrder = (customer, business) => ({
  customer, business,
  $or: [{ status: 'delivered' }, { paymentStatus: 'paid', status: { $ne: 'cancelled' } }],
});

const pageParams = (q) => {
  const page = Math.max(parseInt(q.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 10, 1), 50);
  return { page, limit, skip: (page - 1) * limit };
};
const round = (n) => Math.round(n * 100) / 100;
const publicName = (name) => {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Customer';
  return parts.length === 1 ? parts[0] : `${parts[0]} ${parts[parts.length - 1][0]}.`;
};
const present = (r) => ({
  _id: r._id, stars: r.stars, comment: r.comment, createdAt: r.createdAt, updatedAt: r.updatedAt,
  product: r.product && r.product._id ? { _id: r.product._id, name: r.product.name } : undefined,
  customerName: publicName(r.customer?.fullName),
});

const toObjectId = (id) => (id instanceof mongoose.Types.ObjectId ? id : new mongoose.Types.ObjectId(String(id)));

// Recalculate stored aggregates (store rating = store-level ratings, product rating = product-level ratings)
const recalculate = async ({ business, product }) => {
  const match = product ? { product: toObjectId(product) } : { business: toObjectId(business), product: null };
  const [agg] = await Rating.aggregate([{ $match: match }, { $group: { _id: null, avg: { $avg: '$stars' }, count: { $sum: 1 } } }]);
  const update = { rating: agg ? round(agg.avg) : 0, totalReviews: agg ? agg.count : 0 };
  if (product) await Product.updateOne({ _id: product }, { $set: update });
  else await Business.updateOne({ _id: business }, { $set: update });
  return update;
};

const notifyAdminsIfLow = async (store, before, after) => {
  const wasLow = before.totalReviews > 0 && before.rating < LOW_RATING_THRESHOLD;
  if (after.totalReviews === 0 || after.rating >= LOW_RATING_THRESHOLD || wasLow) return;
  const admins = await Admin.find({ isActive: { $ne: false } }).select('_id').lean();
  await Promise.allSettled(admins.map((a) => createNotification(
    a._id, 'Admin', 'system', 'Store rating dropped below 2',
    `${store.storeName} now has an average rating of ${after.rating} from ${after.totalReviews} review(s).`,
    { businessId: store._id }
  )));
};

// POST /ratings  (customer) - create or edit
const submitRating = async (req, res) => {
  try {
    const { businessId, productId, stars, comment = '' } = req.body;
    const customerId = req.user.userId;

    const store = await Business.findById(businessId).select('storeName owner rating totalReviews');
    if (!store) return error(res, 404, 'Store not found', 'NOT_FOUND');

    const baseQuery = qualifyingOrder(customerId, businessId);
    let order;
    if (productId) {
      const product = await Product.findOne({ _id: productId, business: businessId }).select('name');
      if (!product) return error(res, 404, 'Product not found in this store', 'NOT_FOUND');
      order = await Order.findOne({ ...baseQuery, 'items.product': productId }).select('_id').sort({ createdAt: -1 });
    } else {
      order = await Order.findOne(baseQuery).select('_id').sort({ createdAt: -1 });
    }
    if (!order) {
      return error(res, 403, productId
        ? 'You can rate a product after your order containing it is paid or delivered.'
        : 'You can rate a store after you have a paid or delivered order from it.', 'NOT_ELIGIBLE');
    }

    const filter = { customer: customerId, business: businessId, product: productId || null };
    const existing = await Rating.findOne(filter).select('_id');
    const before = { rating: store.rating, totalReviews: store.totalReviews };
    const rating = await Rating.findOneAndUpdate(
      filter, { $set: { stars, comment, order: order._id } }, { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    const aggregates = await recalculate({ business: businessId, product: productId || undefined });

    if (!existing) {
      createNotification(store.owner, 'BusinessOwner', 'system',
        productId ? 'New product rating' : 'New store rating',
        `A customer gave ${stars} star${stars === 1 ? '' : 's'}${comment ? `: "${comment.slice(0, 120)}"` : '.'}`,
        { businessId: store._id, ratingId: rating._id }).catch(() => {});
    }
    if (!productId) notifyAdminsIfLow(store, before, aggregates).catch(() => {});

    return success(res, existing ? 200 : 201, existing ? 'Rating updated' : 'Rating submitted', { rating: present(rating), ...aggregates });
  } catch (err) {
    console.error('Submit rating error:', err);
    return error(res, 500, 'Error submitting rating', 'SUBMIT_RATING_ERROR');
  }
};

// GET /ratings/eligibility?businessId=  (customer)
const getEligibility = async (req, res) => {
  try {
    const customerId = req.user.userId;
    const { businessId } = req.query;
    const orders = await Order.find(qualifyingOrder(customerId, businessId)).select('items.product').lean();
    const productIds = [...new Set(orders.flatMap((o) => (o.items || []).map((i) => String(i.product))))].slice(0, 50);
    const [products, mine] = await Promise.all([
      Product.find({ _id: { $in: productIds }, business: businessId }).select('name images').lean(),
      Rating.find({ customer: customerId, business: businessId }).select('product stars comment').lean(),
    ]);
    const myStore = mine.find((r) => !r.product) || null;
    const myByProduct = new Map(mine.filter((r) => r.product).map((r) => [String(r.product), r]));
    return success(res, 200, 'Eligibility retrieved', {
      canRateStore: orders.length > 0,
      myStoreRating: myStore && { stars: myStore.stars, comment: myStore.comment },
      products: products.map((p) => ({
        _id: p._id, name: p.name, image: p.images?.[0] || null,
        myRating: myByProduct.has(String(p._id)) ? { stars: myByProduct.get(String(p._id)).stars, comment: myByProduct.get(String(p._id)).comment } : null,
      })),
    });
  } catch (err) {
    console.error('Rating eligibility error:', err);
    return error(res, 500, 'Error checking eligibility', 'ELIGIBILITY_ERROR');
  }
};

const listFor = (match, model, idField) => async (req, res) => {
  try {
    const { page, limit, skip } = pageParams(req.query);
    const id = req.params[idField];
    const query = match(id);
    const [total, ratings, target] = await Promise.all([
      Rating.countDocuments(query),
      Rating.find(query).populate('customer', 'fullName').populate('product', 'name').sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      model.findById(id).select('rating totalReviews').lean(),
    ]);
    return success(res, 200, 'Ratings retrieved', {
      rating: target?.rating || 0, totalReviews: target?.totalReviews || 0,
      ratings: ratings.map(present),
      pagination: { currentPage: page, totalPages: Math.ceil(total / limit), total, limit },
    });
  } catch (err) {
    console.error('List ratings error:', err);
    return error(res, 500, 'Error retrieving ratings', 'GET_RATINGS_ERROR');
  }
};
const getStoreRatings = listFor((id) => ({ business: id, product: null }), Business, 'businessId');
const getProductRatings = listFor((id) => ({ product: id }), Product, 'productId');

// DELETE /ratings/:ratingId  (author or super admin)
const deleteRating = async (req, res) => {
  try {
    const rating = await Rating.findById(req.params.ratingId);
    if (!rating) return error(res, 404, 'Rating not found', 'NOT_FOUND');
    if (req.user.role !== 'super_admin' && String(rating.customer) !== String(req.user.userId)) {
      return error(res, 404, 'Rating not found', 'NOT_FOUND');
    }
    await rating.deleteOne();
    const aggregates = await recalculate({ business: rating.business, product: rating.product || undefined });
    return success(res, 200, 'Rating deleted', aggregates);
  } catch (err) {
    console.error('Delete rating error:', err);
    return error(res, 500, 'Error deleting rating', 'DELETE_RATING_ERROR');
  }
};

module.exports = {
  LOW_RATING_THRESHOLD, qualifyingOrder, recalculate,
  submitRating, getEligibility, getStoreRatings, getProductRatings, deleteRating,
};
