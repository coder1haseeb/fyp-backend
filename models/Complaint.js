const mongoose = require('mongoose');

const CATEGORIES = ['product_quality', 'wrong_or_missing_items', 'delivery', 'overcharging', 'staff_behavior', 'fraud', 'other'];
const STATUSES = ['open', 'in_review', 'resolved', 'rejected', 'dismissed'];

const businessChatMessageSchema = new mongoose.Schema(
  {
    senderRole: { type: String, enum: ['super_admin', 'business_admin'], required: true },
    senderName: { type: String, default: '' },
    message: { type: String, required: true, trim: true, maxlength: 2000 },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

const complaintSchema = new mongoose.Schema(
  {
    complaintId: { type: String, unique: true, required: true },
    customer: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', required: true },
    business: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true },
    order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null },
    category: { type: String, enum: CATEGORIES, default: 'other' },
    subject: { type: String, required: [true, 'Subject is required'], trim: true, maxlength: 120 },
    description: { type: String, required: [true, 'Description is required'], trim: true, maxlength: 2000 },
    images: { type: [String], default: [], select: false },
    imageCount: { type: Number, default: 0 },
    status: { type: String, enum: STATUSES, default: 'open' },
    adminNote: { type: String, default: '', maxlength: 2000 },
    businessContacted: { type: Boolean, default: false },
    businessContactedAt: { type: Date, default: null },
    storeSuspendedByComplaint: { type: Boolean, default: false },
    businessChat: { type: [businessChatMessageSchema], default: [] },
    resolvedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

complaintSchema.index({ customer: 1, createdAt: -1 });
complaintSchema.index({ business: 1, status: 1 });
complaintSchema.index({ business: 1, businessContacted: 1, createdAt: -1 });
complaintSchema.index({ status: 1, createdAt: -1 });

const Complaint = mongoose.model('Complaint', complaintSchema);
Complaint.CATEGORIES = CATEGORIES;
Complaint.STATUSES = STATUSES;
module.exports = Complaint;
