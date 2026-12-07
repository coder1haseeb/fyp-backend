const Order = require('../models/Order');
const { selectStoreItems } = require('../utils/cartSelection');
const Payment = require('../models/Payment');
const Cart = require('../models/Cart');
const Product = require('../models/Product');
const Business = require('../models/Business');
const Return = require('../models/Return');
const { deriveOrderStatusFromReturns, syncStaleDeliveredOrders } = require('../utils/orderReturnStatus');
const { success, error } = require('../utils/ApiResponse');
const createNotification = require('../utils/createNotification');
const checkLowStockAndNotify = require('../utils/stockAlertChecker');
const recordInteraction = require('../utils/recordInteraction');
const { reconcileSafepayPayment } = require('./payment.controller');

// Helper: Generate Order ID
const generateOrderId = async () => {
  const year = new Date().getFullYear();
  const count = await Order.countDocuments({ orderId: { $regex: `^ORD-${year}` } });
  const orderNumber = String(count + 1).padStart(5, '0');
  return `ORD-${year}-${orderNumber}`;
};

// Helper: Generate Invoice ID
const generateInvoiceId = async () => {
  const year = new Date().getFullYear();
  const count = await Order.countDocuments();
  const invoiceNumber = String(count + 1).padStart(5, '0');
  return `INV-${year}-${invoiceNumber}`;
};

// Place Order
const placeOrder = async (req, res) => {
  try {
    const { deliveryAddress, paymentMethod, notes, contact } = req.body;
    const customerId = req.user.userId;

    // Get cart
    const cart = await Cart.findOne({ customer: customerId }).populate('items.product');
    if (!cart || cart.items.length === 0) {
      return error(res, 400, 'Cart is empty', 'EMPTY_CART');
    }

    const selection = selectStoreItems(cart.items, req.body.businessId);
    if (selection.error) return error(res, 400, selection.error, 'STORE_SELECTION_REQUIRED');
    const visibleStore = await Business.exists({ _id: selection.businessId, approvalStatus: 'approved', isActive: true });
    if (!visibleStore) return error(res, 400, 'This store is unavailable for checkout.', 'STORE_UNAVAILABLE');

    // Group items by business
    const ordersByBusiness = {};

    for (const item of selection.items) {
      const product = item.product;

      if (!product || product.status !== 'active') {
        return error(res, 400, 'A product in your cart is no longer available', 'PRODUCT_UNAVAILABLE');
      }

      // Check stock
      if (product.stockQty < item.quantity) {
        return error(
          res,
          400,
          `Insufficient stock for ${product.name}`,
          'INSUFFICIENT_STOCK'
        );
      }

      const businessId = product.business.toString();
      if (!ordersByBusiness[businessId]) {
        ordersByBusiness[businessId] = [];
      }

      ordersByBusiness[businessId].push({
        product: product._id,
        quantity: item.quantity,
        unitPrice: product.price,
        total: product.price * item.quantity,
        productData: product,
      });
    }

    if (Object.keys(ordersByBusiness).length > 1) {
      return error(res, 400, 'Checkout supports one store at a time. Remove items from other stores before placing your order.', 'MULTI_STORE_CART');
    }

    if (paymentMethod === 'bank_transfer') {
      const business = await Business.findById(Object.keys(ordersByBusiness)[0]).select('bankDetails');
      const details = business?.bankDetails;
      if (!details?.bankName || !details?.accountName || !details?.accountNumber || !details?.iban) {
        return error(res, 400, 'This store has not set up bank transfer details yet', 'BANK_DETAILS_MISSING');
      }
    }

    // Create orders and payments
    const createdOrders = [];

    for (const [businessId, items] of Object.entries(ordersByBusiness)) {
      const totalAmount = items.reduce((sum, item) => sum + item.total, 0);

      // Generate order ID
      const orderId = await generateOrderId();

      // Create order
      const order = new Order({
        orderId,
        customer: customerId,
        business: businessId,
        items: items.map(({ product, quantity, unitPrice, total }) => ({
          product,
          quantity,
          unitPrice,
          total,
        })),
        deliveryAddress,
        contact: { fullName: contact.fullName.trim(), email: contact.email.trim().toLowerCase(), phone: contact.phone.trim() },
        paymentMethod,
        paymentStatus: paymentMethod === 'cod' || paymentMethod === 'pay_at_store' ? 'pending' : 'pending',
        status: 'pending',
        notes,
        totalAmount,
        currency: 'PKR',
        timeline: [
          {
            status: 'pending',
            timestamp: new Date(),
          },
        ],
      });

      await order.save();

      // Create payment record
      const payment = new Payment({
        order: order._id,
        method: paymentMethod,
        amount: totalAmount,
        currency: 'PKR',
        status: 'pending',
      });

      await payment.save();

      // Deduct stock
      for (const item of items) {
        await Product.findByIdAndUpdate(item.product, {
          $inc: { stockQty: -item.quantity },
        });

        // Check low stock
        await checkLowStockAndNotify(item.product);
      }

      // Notify business admin
      const business = await Business.findById(businessId).select('owner');
      await createNotification(
        business.owner,
        'BusinessOwner',
        'order_update',
        `New Order Received - ${orderId}`,
        `You have received a new order. Total: PKR ${totalAmount}`,
        {
          orderId: order._id,
          amount: totalAmount,
        }
      );

      createdOrders.push({
        order,
        payment,
      });
    }

    // Clear cart
    await Cart.findOneAndUpdate({ customer: customerId }, { $pull: { items: { _id: { $in: selection.items.map(item => item._id) } } }, $inc: { __v: 1 } });
    for (const created of createdOrders.filter(entry => ['cod', 'pay_at_store'].includes(entry.order.paymentMethod))) {
      for (const item of created.order.items) {
        await recordInteraction(customerId, item.product, 'purchase');
      }
    }

    return success(res, 201, 'Order(s) placed successfully', {
      orders: createdOrders.map((o) => ({
        orderId: o.order.orderId,
        id: o.order._id,
        totalAmount: o.order.totalAmount,
        paymentMethod: o.order.paymentMethod,
        paymentStatus: o.order.paymentStatus,
      })),
      message: 'Proceed to payment',
    });
  } catch (err) {
    console.error('Place order error:', err);
    return error(res, 500, 'Error placing order', 'PLACE_ORDER_ERROR');
  }
};

// Get Customer Orders
const getOrders = async (req, res) => {
  try {
    const { status, page = 1, limit = 10 } = req.query;
    const customerId = req.user.userId;
    const skip = (page - 1) * limit;

    await syncStaleDeliveredOrders({ customer: customerId });

    const query = { customer: customerId };
    if (status) query.status = status;

    const total = await Order.countDocuments(query);
    const orders = await Order.find(query)
      .populate('business', 'storeName logo')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .lean();

    const pendingSafepayOrders = orders.filter(order =>
      order.paymentMethod === 'safepay' && order.paymentStatus === 'pending' && order.status !== 'cancelled'
    );
    if (pendingSafepayOrders.length) {
      const byId = new Map(pendingSafepayOrders.map(order => [String(order._id), order]));
      const payments = await Payment.find({
        order: { $in: pendingSafepayOrders.map(order => order._id) },
        method: 'safepay',
      }).lean();
      await Promise.all(payments.map(async payment => {
        const order = byId.get(String(payment.order));
        if (!order) return;
        try {
          if (payment.status === 'paid') {
            await Order.findByIdAndUpdate(order._id, { paymentStatus: 'paid' });
            order.paymentStatus = 'paid';
          } else if (payment.status === 'pending' && payment.transactionReference &&
                     await reconcileSafepayPayment({ ...payment, order })) {
            order.paymentStatus = 'paid';
          }
        } catch (err) {
          console.error('Safepay order list reconciliation error:', err);
        }
      }));
    }

    const bankOrders = orders.filter(order => order.paymentMethod === 'bank_transfer');
    if (bankOrders.length) {
      const proofs = await Payment.find({ order: { $in: bankOrders.map(order => order._id) }, method: 'bank_transfer' })
        .select('order proofStatus').lean();
      const proofByOrder = new Map(proofs.map(payment => [String(payment.order), payment.proofStatus]));
      for (const order of bankOrders) order.proofStatus = proofByOrder.get(String(order._id)) || 'none';
    }

    return success(res, 200, 'Orders retrieved', {
      orders,
      pagination: {
        currentPage: parseInt(page),
        totalPages: Math.ceil(total / limit),
        total,
        limit: parseInt(limit),
      },
    });
  } catch (err) {
    console.error('Get orders error:', err);
    return error(res, 500, 'Error retrieving orders', 'GET_ORDERS_ERROR');
  }
};

// Get Order by ID
const getOrderById = async (req, res) => {
  try {
    const { orderId } = req.params;
    const customerId = req.user.userId;

    const order = await Order.findById(orderId)
      .populate('customer', 'fullName email phone')
      .populate('business', 'storeName phone address city bankDetails')
      .populate('items.product', 'name price images');

    if (!order || order.customer._id.toString() !== customerId) {
      return error(res, 404, 'Order not found', 'NOT_FOUND');
    }
    const [payment, orderReturns] = await Promise.all([
      Payment.findOne({ order: order._id }),
      Return.find({ order: order._id }).select('returnId status orderItem.productId').lean(),
    ]);
    if (order.status === 'delivered' && orderReturns.length) {
      const derived = deriveOrderStatusFromReturns(orderReturns);
      if (derived !== 'delivered') {
        order.status = derived;
        await Order.updateOne({ _id: order._id, status: 'delivered' }, { $set: { status: derived } });
      }
    }
    if (payment?.method === 'safepay' && payment.status === 'pending' && order.paymentStatus === 'pending') {
      try {
        if (await reconcileSafepayPayment({ ...payment.toObject(), order })) order.paymentStatus = 'paid';
      } catch (err) {
        console.error('Safepay order reconciliation error:', err);
      }
    }

    res.set('Cache-Control', 'no-store');
    return success(res, 200, 'Order retrieved', {
      ...order.toObject(),
      paymentId: payment?._id,
      proofStatus: payment?.proofStatus || 'none',
      returns: orderReturns.map((r) => ({
        _id: r._id,
        returnId: r.returnId,
        status: r.status,
        productId: r.orderItem?.productId,
      })),
    });
  } catch (err) {
    console.error('Get order by ID error:', err);
    return error(res, 500, 'Error retrieving order', 'GET_ORDER_ERROR');
  }
};

// Cancel Order
const cancelOrder = async (req, res) => {
  try {
    const { orderId } = req.params;
    const customerId = req.user.userId;

    const order = await Order.findById(orderId);

    if (!order || order.customer.toString() !== customerId) {
      return error(res, 404, 'Order not found', 'NOT_FOUND');
    }

    if (order.status !== 'pending') {
      return error(res, 400, 'Only pending orders can be cancelled', 'CANNOT_CANCEL');
    }

    // Restore stock
    for (const item of order.items) {
      await Product.findByIdAndUpdate(item.product, {
        $inc: { stockQty: item.quantity },
      });
    }

    order.status = 'cancelled';
    order.timeline.push({
      status: 'cancelled',
      timestamp: new Date(),
    });

    await order.save();

    // Notify business admin
    const business = await Business.findById(order.business).select('owner');
    await createNotification(
      business.owner,
      'BusinessOwner',
      'order_update',
      `Order Cancelled - ${order.orderId}`,
      `Order ${order.orderId} has been cancelled by the customer`,
      {
        orderId: order._id,
      }
    );

    return success(res, 200, 'Order cancelled successfully', order);
  } catch (err) {
    console.error('Cancel order error:', err);
    return error(res, 500, 'Error cancelling order', 'CANCEL_ORDER_ERROR');
  }
};

module.exports = {
  placeOrder,
  getOrders,
  getOrderById,
  cancelOrder,
};
