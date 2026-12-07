const Order = require('../models/Order');
const Return = require('../models/Return');

/**
 * Derive an order's return-aware status from its Return documents.
 * Priority: any approved -> 'returned'; else any pending -> 'return_requested'; else 'delivered'.
 */
const deriveOrderStatusFromReturns = (returns) => {
  if (returns.some((r) => r.status === 'approved')) return 'returned';
  if (returns.some((r) => r.status === 'pending')) return 'return_requested';
  return 'delivered';
};

/**
 * Backfill any stale 'delivered' orders for a customer or business that already have active returns.
 */
const syncStaleDeliveredOrders = async (ownerFilter) => {
  const activeReturns = await Return.find({ ...ownerFilter, status: { $in: ['pending', 'approved'] } })
    .select('order status')
    .lean();
  if (!activeReturns.length) return;

  const returnedIds = new Set();
  const requestedIds = new Set();
  for (const r of activeReturns) {
    const id = String(r.order);
    if (r.status === 'approved') {
      returnedIds.add(id);
      requestedIds.delete(id);
    } else if (!returnedIds.has(id)) {
      requestedIds.add(id);
    }
  }

  const updates = [];
  if (returnedIds.size) {
    updates.push(Order.updateMany({ _id: { $in: [...returnedIds] }, status: 'delivered' }, { $set: { status: 'returned' } }));
  }
  if (requestedIds.size) {
    updates.push(Order.updateMany({ _id: { $in: [...requestedIds] }, status: 'delivered' }, { $set: { status: 'return_requested' } }));
  }
  if (updates.length) await Promise.all(updates);
};

module.exports = { deriveOrderStatusFromReturns, syncStaleDeliveredOrders };
