const crypto = require('crypto');
const Complaint = require('../models/Complaint');
const Business = require('../models/Business');
const Order = require('../models/Order');
const Admin = require('../models/Admin');
const { success, error } = require('../utils/ApiResponse');
const createNotification = require('../utils/createNotification');

const DAILY_LIMIT_PER_STORE = 3;
const MAX_IMAGES = 3;
const MAX_IMAGE_CHARS = 2 * 1024 * 1024; // base64 length, roughly 1.5 MB of image
const validImage = (v) => typeof v === 'string' && v.length <= MAX_IMAGE_CHARS
  && /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(v);

const generateComplaintId = () => `CMP-${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
const pageParams = (q) => {
  const page = Math.max(parseInt(q.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 10, 1), 50);
  return { page, limit, skip: (page - 1) * limit };
};
const pagination = (page, limit, total) => ({ currentPage: page, totalPages: Math.ceil(total / limit), total, limit });

// Customer: file a complaint about a store
const createComplaint = async (req, res) => {
  try {
    const { businessId, orderId, category, subject, description } = req.body;
    const images = req.body.images === undefined ? [] : req.body.images;
    if (!Array.isArray(images) || images.length > MAX_IMAGES || !images.every(validImage)) {
      return error(res, 400, `Attach up to ${MAX_IMAGES} JPG, PNG or WebP screenshots, each under 1.5 MB`, 'INVALID_IMAGES');
    }
    const customerId = req.user.userId;

    const business = await Business.findById(businessId).select('storeName');
    if (!business) return error(res, 404, 'Store not found', 'NOT_FOUND');

    let order = null;
    if (orderId) {
      order = await Order.findById(orderId).select('customer business orderId');
      if (!order || String(order.customer) !== String(customerId) || String(order.business) !== String(businessId)) {
        return error(res, 400, 'That order does not belong to you or this store', 'INVALID_ORDER');
      }
    }

    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recent = await Complaint.countDocuments({ customer: customerId, business: businessId, createdAt: { $gte: since } });
    if (recent >= DAILY_LIMIT_PER_STORE) {
      return error(res, 429, 'You have reached the daily complaint limit for this store. Please try again tomorrow.', 'RATE_LIMITED');
    }

    const complaint = await Complaint.create({
      complaintId: generateComplaintId(),
      customer: customerId,
      business: businessId,
      order: order ? order._id : null,
      category: category || 'other',
      subject,
      description,
      images,
      imageCount: images.length,
    });

    // Notify every super admin; a failed notification must not fail the complaint
    const admins = await Admin.find({ isActive: { $ne: false } }).select('_id').lean();
    await Promise.allSettled(admins.map((admin) => createNotification(
      admin._id, 'Admin', 'complaint',
      `New complaint - ${complaint.complaintId}`,
      `A customer filed a complaint about ${business.storeName}: ${subject}`,
      { complaintId: complaint._id, businessId: business._id }
    )));

    const result = complaint.toObject();
    delete result.images;
    return success(res, 201, 'Complaint submitted', result);
  } catch (err) {
    console.error('Create complaint error:', err);
    return error(res, 500, 'Error submitting complaint', 'CREATE_COMPLAINT_ERROR');
  }
};

// Customer: own complaints
const getMyComplaints = async (req, res) => {
  try {
    const { page, limit, skip } = pageParams(req.query);
    const query = { customer: req.user.userId };
    if (req.query.status) query.status = req.query.status;
    const [total, complaints] = await Promise.all([
      Complaint.countDocuments(query),
      Complaint.find(query).populate('business', 'storeName').populate('order', 'orderId')
        .sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    ]);
    return success(res, 200, 'Complaints retrieved', { complaints, pagination: pagination(page, limit, total) });
  } catch (err) {
    console.error('Get complaints error:', err);
    return error(res, 500, 'Error retrieving complaints', 'GET_COMPLAINTS_ERROR');
  }
};

// Customer: orders from a store (to optionally link a complaint)
const getStoreOrders = async (req, res) => {
  try {
    const orders = await Order.find({ customer: req.user.userId, business: req.params.businessId })
      .select('orderId createdAt').sort({ createdAt: -1 }).limit(20).lean();
    return success(res, 200, 'Orders retrieved', { orders });
  } catch (err) {
    console.error('Get store orders error:', err);
    return error(res, 500, 'Error retrieving orders', 'GET_ORDERS_ERROR');
  }
};

// Admin: list complaints
const adminList = async (req, res) => {
  try {
    const { page, limit, skip } = pageParams(req.query);
    const query = {};
    if (req.query.status) query.status = req.query.status;
    if (req.query.businessId) query.business = req.query.businessId;
    const [total, complaints, counts] = await Promise.all([
      Complaint.countDocuments(query),
      Complaint.find(query).populate('business', 'storeName city').populate('customer', 'fullName email phone')
        .populate('order', 'orderId').sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Complaint.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    ]);
    const summary = Object.fromEntries(Complaint.STATUSES.map((s) => [s, 0]));
    counts.forEach((c) => { summary[c._id] = c.count; });
    return success(res, 200, 'Complaints retrieved', { complaints, summary, pagination: pagination(page, limit, total) });
  } catch (err) {
    console.error('Admin get complaints error:', err);
    return error(res, 500, 'Error retrieving complaints', 'GET_COMPLAINTS_ERROR');
  }
};

// Admin: update status / add note, notify the customer
const adminUpdate = async (req, res) => {
  try {
    const { status, adminNote } = req.body;
    const complaint = await Complaint.findById(req.params.complaintId).populate('business', 'storeName');
    if (!complaint) return error(res, 404, 'Complaint not found', 'NOT_FOUND');

    const changed = (status && status !== complaint.status) || (adminNote !== undefined && adminNote !== complaint.adminNote);
    if (status) {
      complaint.status = status;
      complaint.resolvedAt = ['resolved', 'dismissed'].includes(status) ? new Date() : null;
    }
    if (adminNote !== undefined) complaint.adminNote = adminNote;
    await complaint.save();

    if (changed) {
      createNotification(
        complaint.customer, 'Customer', 'complaint',
        `Complaint ${complaint.complaintId} updated`,
        `Your complaint about ${complaint.business?.storeName || 'the store'} is now "${complaint.status.replace('_', ' ')}".${complaint.adminNote ? ` Admin note: ${complaint.adminNote}` : ''}`,
        { complaintId: complaint._id }
      ).catch(() => {});
    }
    return success(res, 200, 'Complaint updated', complaint);
  } catch (err) {
    console.error('Admin update complaint error:', err);
    return error(res, 500, 'Error updating complaint', 'UPDATE_COMPLAINT_ERROR');
  }
};

// Screenshots (loaded on demand; owner or super admin only)
const getImages = async (req, res) => {
  try {
    const complaint = await Complaint.findById(req.params.complaintId).select('+images customer').lean();
    if (!complaint) return error(res, 404, 'Complaint not found', 'NOT_FOUND');
    if (req.user.role !== 'super_admin' && String(complaint.customer) !== String(req.user.userId)) {
      return error(res, 404, 'Complaint not found', 'NOT_FOUND');
    }
    return success(res, 200, 'Screenshots retrieved', { images: complaint.images || [] });
  } catch (err) {
    console.error('Get complaint images error:', err);
    return error(res, 500, 'Error retrieving screenshots', 'GET_IMAGES_ERROR');
  }
};

module.exports = { createComplaint, getMyComplaints, getStoreOrders, adminList, adminUpdate, getImages };
