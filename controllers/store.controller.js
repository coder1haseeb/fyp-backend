const Business = require('../models/Business');
const Product = require('../models/Product');
const { success, error } = require('../utils/ApiResponse');

const getNearbyStores = async (req, res) => {
  try {
    const latitude = Number(req.query.latitude);
    const longitude = Number(req.query.longitude);
    const radiusKm = Number(req.query.radiusKm || 5);
    const limit = Number(req.query.limit || 20);
    const stores = await Business.aggregate([
      { $geoNear: {
        near: { type: 'Point', coordinates: [longitude, latitude] },
        distanceField: 'distanceMeters',
        maxDistance: radiusKm * 1000,
        spherical: true,
        key: 'location',
        query: { approvalStatus: 'approved', isActive: true },
      } },
      { $limit: limit },
      { $project: { storeName: 1, category: 1, description: 1, logo: 1, coverImage: 1, address: 1, city: 1, location: 1, rating: 1, totalReviews: 1, distanceKm: { $round: [{ $divide: ['$distanceMeters', 1000] }, 2] } } },
    ]);
    return success(res, 200, 'Nearby stores retrieved', { stores });
  } catch (err) {
    console.error('Get nearby stores error:', err);
    return error(res, 500, 'Error retrieving nearby stores', 'NEARBY_STORES_ERROR');
  }
};

// Get All Stores
const getStores = async (req, res) => {
  try {
    const { city, category, rating, page = 1, limit = 10, search } = req.query;
    const skip = (page - 1) * limit;

    const query = {
      approvalStatus: 'approved',
      isActive: true,
    };

    if (city) query.city = city;
    if (category) query.category = category;
    if (rating) query.rating = { $gte: parseFloat(rating) };
    if (search) {
      const escaped = String(search).trim().slice(0, 80).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query.$or = [
        { storeName: { $regex: escaped, $options: 'i' } },
        { description: { $regex: escaped, $options: 'i' } },
      ];
    }

    const total = await Business.countDocuments(query);
    const stores = await Business.find(query)
      .populate('category', 'name icon')
      .populate('owner', 'fullName email phone')
      .sort({ rating: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .lean();

    return success(res, 200, 'Stores retrieved', {
      stores,
      pagination: {
        currentPage: parseInt(page),
        totalPages: Math.ceil(total / limit),
        total,
        limit: parseInt(limit),
      },
    });
  } catch (err) {
    console.error('Get stores error:', err);
    return error(res, 500, 'Error retrieving stores', 'GET_STORES_ERROR');
  }
};

// Get Store by ID
const getStoreById = async (req, res) => {
  try {
    const { storeId } = req.params;

    const store = await Business.findById(storeId)
      .populate('category', 'name icon')
      .populate('owner', 'fullName email phone')
      .lean();

    if (!store || store.approvalStatus !== 'approved' || !store.isActive) {
      return error(res, 404, 'Store not found', 'NOT_FOUND');
    }

    return success(res, 200, 'Store retrieved', store);
  } catch (err) {
    console.error('Get store by ID error:', err);
    return error(res, 500, 'Error retrieving store', 'GET_STORE_ERROR');
  }
};

// Get Store Products
const getStoreProducts = async (req, res) => {
  try {
    const { storeId } = req.params;
    const visibleStore = await Business.exists({ _id: storeId, approvalStatus: 'approved', isActive: true });
    if (!visibleStore) return error(res, 404, 'Store not found', 'NOT_FOUND');
    const { category, page = 1, limit = 10, search } = req.query;
    const skip = (page - 1) * limit;

    const query = {
      business: storeId,
      status: 'active',
    };

    if (category) query.category = category;
    if (search) {
      query.$or = [
        { name: { $regex: search, $options: 'i' } },
        { description: { $regex: search, $options: 'i' } },
      ];
    }

    const total = await Product.countDocuments(query);
    const products = await Product.find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .lean();

    return success(res, 200, 'Store products retrieved', {
      products,
      pagination: {
        currentPage: parseInt(page),
        totalPages: Math.ceil(total / limit),
        total,
        limit: parseInt(limit),
      },
    });
  } catch (err) {
    console.error('Get store products error:', err);
    return error(res, 500, 'Error retrieving products', 'GET_PRODUCTS_ERROR');
  }
};

module.exports = {
  getNearbyStores,
  getStores,
  getStoreById,
  getStoreProducts,
};
