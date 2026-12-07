const mongoose = require('mongoose');

const ratingSchema = new mongoose.Schema(
  {
    customer: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', required: true },
    business: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true },
    // null = rating for the store itself; set = rating for that product
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', default: null },
    order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null },
    stars: { type: Number, required: true, min: 1, max: 5, validate: Number.isInteger },
    comment: { type: String, default: '', trim: true, maxlength: 1000 },
  },
  { timestamps: true }
);

ratingSchema.index({ customer: 1, business: 1, product: 1 }, { unique: true });
ratingSchema.index({ business: 1, product: 1, createdAt: -1 });
ratingSchema.index({ product: 1, createdAt: -1 });

module.exports = mongoose.model('Rating', ratingSchema);
