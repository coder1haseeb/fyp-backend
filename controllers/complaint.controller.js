const crypto = require('crypto');
const Complaint = require('../models/Complaint');
const Business = require('../models/Business');
const BusinessOwner = require('../models/BusinessOwner');
const Order = require('../models/Order');
const Admin = require('../models/Admin');
const { success, error } = require('../utils/ApiResponse');
const createNotification = require('../utils/createNotification');
const mailer = require('../config/mailer');

const DAILY_LIMIT_PER_STORE = 3;
const MAX_IMAGES = 3;
const MAX_IMAGE_CHARS = 2 * 1024 * 1024; // base64 length, roughly 1.5 MB of image
const TERMINAL_STATUSES = ['resolved', 'rejected', 'dismissed'];
const validImage = (v) => typeof v === 'string' && v.length <= MAX_IMAGE_CHARS
  && /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(v);

const generateComplaintId = () => `CMP-${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
const pageParams = (q) => {
  const page = Math.max(parseInt(q.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 10, 1), 50);
  return { page, limit, skip: (page - 1) * limit };
};
const pagination = (page, limit, total) => ({ currentPage: page, totalPages: Math.ceil(total / limit), total, limit });

const escapeHtml = (str) => String(str || '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const maskCustomerName = (name) => {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Customer';
  return parts.length === 1 ? parts[0] : `${parts[0]} ${parts[parts.length - 1][0]}.`;
};

const resolveBusinessId = async (req) => {
  if (req.user?.businessId) return req.user.businessId;
  const biz = await Business.findOne({ owner: req.user?.userId }).select('_id').lean();
  return biz?._id || null;
};

const sendBusinessComplaintEmail = async (toEmail, subject, heading, lines) => {
  if (!toEmail) return;
  const body = lines.map((line) => `<p style="margin: 8px 0; color: #333;">${line}</p>`).join('');
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      <h2 style="color: #253027;">${escapeHtml(heading)}</h2>
      ${body}
      <hr style="border: none; border-top: 1px solid #ddd; margin: 20px 0;">
      <p style="color: #666; font-size: 12px;">LocalBiz Platform Administration</p>
    </div>
  `;
  try {
    await mailer.sendMail(toEmail, subject, html);
  } catch (err) {
    console.error('Business complaint email failed:', err);
  }
};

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
    delete result.businessChat;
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
      Complaint.find(query)
        .select('-businessChat -businessContacted -businessContactedAt')
        .populate('business', 'storeName')
        .populate('order', 'orderId')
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
      Complaint.find(query)
        .populate('business', 'storeName city isActive')
        .populate('customer', 'fullName email phone')
        .populate('order', 'orderId')
        .sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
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

// Business Owner: list ONLY complaints where admin contacted the business
const businessList = async (req, res) => {
  try {
    const businessId = await resolveBusinessId(req);
    if (!businessId) return error(res, 404, 'Business not found', 'NOT_FOUND');

    const { page, limit, skip } = pageParams(req.query);
    const query = { business: businessId, businessContacted: true };
    if (req.query.status) query.status = req.query.status;

    const [total, complaints] = await Promise.all([
      Complaint.countDocuments(query),
      Complaint.find(query)
        .select('-images')
        .populate('business', 'storeName city isActive')
        .populate('customer', 'fullName')
        .populate('order', 'orderId')
        .sort({ updatedAt: -1 }).skip(skip).limit(limit).lean(),
    ]);

    const sanitized = complaints.map((c) => ({
      ...c,
      customer: { fullName: maskCustomerName(c.customer?.fullName) },
    }));
    return success(res, 200, 'Complaints retrieved', { complaints: sanitized, pagination: pagination(page, limit, total) });
  } catch (err) {
    console.error('Business get complaints error:', err);
    return error(res, 500, 'Error retrieving complaints', 'GET_COMPLAINTS_ERROR');
  }
};

// Shared: get complaint detail for customer, contacted business owner, or super admin
const getComplaintById = async (req, res) => {
  try {
    const complaint = await Complaint.findById(req.params.complaintId)
      .populate('business', 'storeName city phone isActive owner')
      .populate('customer', 'fullName email phone')
      .populate('order', 'orderId status totalAmount createdAt')
      .lean();
    if (!complaint) return error(res, 404, 'Complaint not found', 'NOT_FOUND');

    if (req.user.role === 'customer') {
      if (String(complaint.customer?._id || complaint.customer) !== String(req.user.userId)) {
        return error(res, 404, 'Complaint not found', 'NOT_FOUND');
      }
      const out = { ...complaint };
      delete out.businessChat;
      delete out.businessContacted;
      delete out.businessContactedAt;
      if (out.business && typeof out.business === 'object') {
        const { owner, ...restBiz } = out.business;
        out.business = restBiz;
      }
      return success(res, 200, 'Complaint retrieved', out);
    }

    if (req.user.role === 'business_admin') {
      const businessId = await resolveBusinessId(req);
      const bizId = complaint.business?._id || complaint.business;
      if (!businessId || String(bizId) !== String(businessId) || complaint.businessContacted !== true) {
        return error(res, 404, 'Complaint not found', 'NOT_FOUND');
      }
      const out = {
        ...complaint,
        customer: { fullName: maskCustomerName(complaint.customer?.fullName) },
      };
      if (out.business && typeof out.business === 'object') {
        const { owner, ...restBiz } = out.business;
        out.business = restBiz;
      }
      return success(res, 200, 'Complaint retrieved', out);
    }

    if (req.user.role === 'super_admin') {
      return success(res, 200, 'Complaint retrieved', complaint);
    }

    return error(res, 404, 'Complaint not found', 'NOT_FOUND');
  } catch (err) {
    console.error('Get complaint detail error:', err);
    return error(res, 500, 'Error retrieving complaint', 'GET_COMPLAINT_ERROR');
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
      complaint.resolvedAt = TERMINAL_STATUSES.includes(status) ? new Date() : null;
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

// Helper: send inquiry/message from admin to business owner + notify + email
const sendAdminInquiryToBusiness = async (complaint, message, { forceEmail = false } = {}) => {
  const business = await Business.findById(complaint.business).select('storeName owner').lean();
  const owner = business?.owner ? await BusinessOwner.findById(business.owner).select('fullName email').lean() : null;

  const firstContact = !complaint.businessContacted;
  complaint.businessContacted = true;
  if (firstContact) complaint.businessContactedAt = new Date();
  if (complaint.status === 'open') complaint.status = 'in_review';
  complaint.businessChat = complaint.businessChat || [];
  complaint.businessChat.push({
    senderRole: 'super_admin',
    senderName: 'LocalBiz Admin',
    message,
    createdAt: new Date(),
  });
  await complaint.save();

  if (owner?._id) {
    await createNotification(
      owner._id, 'BusinessOwner', 'complaint',
      `Admin inquiry - ${complaint.complaintId}`,
      `Admin contacted you regarding complaint ${complaint.complaintId} (${complaint.subject}): ${message.slice(0, 140)}`,
      { complaintId: complaint._id, businessId: business._id }
    ).catch(() => {});
  }

  if (owner?.email && (firstContact || forceEmail)) {
    await sendBusinessComplaintEmail(
      owner.email,
      `LocalBiz Admin Inquiry: Complaint ${complaint.complaintId}`,
      `Store Complaint Inquiry (${complaint.complaintId})`,
      [
        `Hello ${escapeHtml(owner.fullName || 'Store Owner')},`,
        `An administrator has contacted you regarding a customer complaint about <strong>${escapeHtml(business?.storeName || 'your store')}</strong>.`,
        `<strong>Subject:</strong> ${escapeHtml(complaint.subject)}`,
        `<strong>Admin message:</strong><br/>${escapeHtml(message).replace(/\n/g, '<br/>')}`,
        `Please sign in to your Business Dashboard and open <strong>Complaints</strong> to review the complaint and reply.`,
      ]
    );
  }

  return complaint;
};

// Admin: open investigation chat & notify + email business owner
const contactBusiness = async (req, res) => {
  try {
    const message = String(req.body.message || '').trim();
    if (message.length < 3) return error(res, 400, 'Message must be at least 3 characters', 'VALIDATION_ERROR');

    const complaint = await Complaint.findById(req.params.complaintId);
    if (!complaint) return error(res, 404, 'Complaint not found', 'NOT_FOUND');

    await sendAdminInquiryToBusiness(complaint, message, { forceEmail: true });
    return success(res, 200, 'Business contacted', complaint);
  } catch (err) {
    console.error('Contact business error:', err);
    return error(res, 500, 'Error contacting business', 'CONTACT_BUSINESS_ERROR');
  }
};

// Admin or contacted business owner: post investigation chat message
const postChatMessage = async (req, res) => {
  try {
    const message = String(req.body.message || '').trim();
    if (!message) return error(res, 400, 'Message is required', 'VALIDATION_ERROR');

    const complaint = await Complaint.findById(req.params.complaintId);
    if (!complaint) return error(res, 404, 'Complaint not found', 'NOT_FOUND');

    if (req.user.role === 'super_admin') {
      await sendAdminInquiryToBusiness(complaint, message, { forceEmail: !complaint.businessContacted });
      return success(res, 201, 'Message sent', complaint);
    }

    if (req.user.role === 'business_admin') {
      const businessId = await resolveBusinessId(req);
      if (!businessId || String(complaint.business) !== String(businessId) || complaint.businessContacted !== true) {
        return error(res, 404, 'Complaint not found', 'NOT_FOUND');
      }
      const business = await Business.findById(businessId).select('storeName').lean();
      complaint.businessChat = complaint.businessChat || [];
      complaint.businessChat.push({
        senderRole: 'business_admin',
        senderName: business?.storeName || 'Store Owner',
        message,
        createdAt: new Date(),
      });
      await complaint.save();

      const admins = await Admin.find({ isActive: { $ne: false } }).select('_id').lean();
      await Promise.allSettled(admins.map((admin) => createNotification(
        admin._id, 'Admin', 'complaint',
        `Store reply - ${complaint.complaintId}`,
        `${business?.storeName || 'Store'} replied on complaint ${complaint.complaintId}: ${message.slice(0, 140)}`,
        { complaintId: complaint._id, businessId }
      )));

      return success(res, 201, 'Message sent', complaint);
    }

    return error(res, 403, 'Not authorized', 'FORBIDDEN');
  } catch (err) {
    console.error('Post complaint chat message error:', err);
    return error(res, 500, 'Error sending message', 'CHAT_MESSAGE_ERROR');
  }
};

// Admin: suspend store from a complaint
const suspendStoreFromComplaint = async (req, res) => {
  try {
    const { reason = '', adminNote, markResolved = true } = req.body || {};
    const complaint = await Complaint.findById(req.params.complaintId);
    if (!complaint) return error(res, 404, 'Complaint not found', 'NOT_FOUND');

    const business = await Business.findById(complaint.business);
    if (!business) return error(res, 404, 'Store not found', 'NOT_FOUND');

    business.isActive = false;
    await business.save();

    complaint.storeSuspendedByComplaint = true;
    if (adminNote !== undefined) complaint.adminNote = adminNote;
    if (markResolved !== false) {
      complaint.status = 'resolved';
      complaint.resolvedAt = new Date();
    }
    await complaint.save();

    const owner = business.owner ? await BusinessOwner.findById(business.owner).select('fullName email').lean() : null;
    if (owner?._id) {
      await createNotification(
        owner._id, 'BusinessOwner', 'complaint',
        `Store Suspended - ${complaint.complaintId}`,
        `Your store "${business.storeName}" has been suspended following complaint ${complaint.complaintId}.${reason ? ` Reason: ${reason}` : ''}`,
        { complaintId: complaint._id, businessId: business._id }
      ).catch(() => {});

      if (owner.email) {
        await sendBusinessComplaintEmail(
          owner.email,
          `Important: Your store ${business.storeName} has been suspended`,
          `Store Suspension Notice (${complaint.complaintId})`,
          [
            `Hello ${escapeHtml(owner.fullName || 'Store Owner')},`,
            `Your store <strong>${escapeHtml(business.storeName)}</strong> has been suspended by LocalBiz administration following review of complaint <strong>${escapeHtml(complaint.complaintId)}</strong>.`,
            ...(reason ? [`<strong>Reason:</strong> ${escapeHtml(reason)}`] : []),
            `While suspended, your store and products are hidden from customers.`,
          ]
        );
      }
    }

    createNotification(
      complaint.customer, 'Customer', 'complaint',
      `Complaint ${complaint.complaintId} updated`,
      `Action has been taken on your complaint about ${business.storeName}. Status: ${complaint.status.replace('_', ' ')}.`,
      { complaintId: complaint._id }
    ).catch(() => {});

    return success(res, 200, 'Store suspended', {
      complaint,
      business: { _id: business._id, storeName: business.storeName, isActive: business.isActive },
    });
  } catch (err) {
    console.error('Suspend store from complaint error:', err);
    return error(res, 500, 'Error suspending store', 'SUSPEND_STORE_ERROR');
  }
};

// Screenshots (loaded on demand; customer owner, contacted business owner, or super admin)
const getImages = async (req, res) => {
  try {
    const complaint = await Complaint.findById(req.params.complaintId)
      .select('+images customer business businessContacted')
      .lean();
    if (!complaint) return error(res, 404, 'Complaint not found', 'NOT_FOUND');

    if (req.user.role === 'super_admin') {
      return success(res, 200, 'Screenshots retrieved', { images: complaint.images || [] });
    }
    if (req.user.role === 'customer' && String(complaint.customer) === String(req.user.userId)) {
      return success(res, 200, 'Screenshots retrieved', { images: complaint.images || [] });
    }
    if (req.user.role === 'business_admin') {
      const businessId = await resolveBusinessId(req);
      if (businessId && String(complaint.business) === String(businessId) && complaint.businessContacted === true) {
        return success(res, 200, 'Screenshots retrieved', { images: complaint.images || [] });
      }
    }
    return error(res, 404, 'Complaint not found', 'NOT_FOUND');
  } catch (err) {
    console.error('Get complaint images error:', err);
    return error(res, 500, 'Error retrieving screenshots', 'GET_IMAGES_ERROR');
  }
};

module.exports = {
  createComplaint,
  getMyComplaints,
  getStoreOrders,
  adminList,
  businessList,
  getComplaintById,
  adminUpdate,
  contactBusiness,
  postChatMessage,
  suspendStoreFromComplaint,
  getImages,
};
