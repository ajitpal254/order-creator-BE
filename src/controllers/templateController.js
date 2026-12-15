import mongoose from 'mongoose';
import { OrderTemplate } from '../models/OrderTemplate.js';
import { Order } from '../models/Order.js';
import { Product, isOrderable } from '../models/Product.js';
import { parsePagination, paginatedResponse } from '../utils/paginate.js';
import { deepCopyItems, saveDraftOrder } from '../utils/draftOrder.js';
import { getTierDiscountPercent } from '../utils/pricing.js';
import { logger } from '../utils/logger.js';

// Staff roles (mirrors STAFF_ROLES in orderController.js): staff keep
// the stored-price template workflow; buyers are repriced from the
// catalog (C1 review fix — see createOrderFromTemplate).
const STAFF_ROLES = [
  'admin',
  'sales_manager',
  'production_supervisor',
  'qc_inspector',
  'shipping_officer',
  'super_admin',
];

/**
 * Order templates (FEAT-05, v0.5) — /api/templates.
 *
 * Every route is authenticated (protect) and owner-scoped: templates
 * are only ever queried with { user: req.user._id }, so another user's
 * template is indistinguishable from a missing one (404, SEC-01).
 */

const round2 = (n) => parseFloat(n.toFixed(2));

const findOwnTemplate = (id, userId) => {
  if (!mongoose.isValidObjectId(id)) return null;
  return OrderTemplate.findOne({ _id: id, user: userId });
};

// @desc List the caller's templates (paginated envelope)
// @route GET /api/templates
export const getMyTemplates = async (req, res) => {
  try {
    const filter = { user: req.user._id };
    const { page, limit, skip } = parsePagination(req);
    const [templates, total] = await Promise.all([
      OrderTemplate.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
      OrderTemplate.countDocuments(filter),
    ]);
    return paginatedResponse(res, { items: templates, total, page, limit });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Create a template from explicit items or by snapshotting an own order
// @route POST /api/templates
export const createTemplate = async (req, res) => {
  try {
    const { name, items, fromOrderId } = req.body;

    let templateItems;
    if (fromOrderId) {
      // Snapshot an existing order — own orders only (404 otherwise).
      if (!mongoose.isValidObjectId(fromOrderId)) {
        return res.status(404).json({ success: false, message: 'Order not found' });
      }
      const sourceOrder = await Order.findOne({ _id: fromOrderId, user: req.user._id });
      if (!sourceOrder) {
        return res.status(404).json({ success: false, message: 'Order not found' });
      }
      templateItems = deepCopyItems(sourceOrder.items);
    } else if (Array.isArray(items) && items.length > 0) {
      templateItems = deepCopyItems(items).map((item) => ({
        ...item,
        // Keep the stored total consistent when the caller sent only a
        // unit price (same unitPrice × quantity the item itself states).
        totalPrice:
          item.totalPrice ?? round2((Number(item.unitPrice) || 0) * (Number(item.quantity) || 0)),
      }));
    } else {
      return res.status(400).json({
        success: false,
        message: 'Provide either items or fromOrderId to create a template.',
      });
    }

    const template = await OrderTemplate.create({
      user: req.user._id,
      name,
      items: templateItems,
    });

    return res.status(201).json({ success: true, data: template });
  } catch (error) {
    logger.error('Error creating order template', { error: error.message });
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Delete one of the caller's templates
// @route DELETE /api/templates/:id
export const deleteTemplate = async (req, res) => {
  try {
    const template = await findOwnTemplate(req.params.id, req.user._id);
    if (!template) {
      return res.status(404).json({ success: false, message: 'Template not found' });
    }
    await template.deleteOne();
    return res.status(200).json({ success: true, message: 'Template deleted successfully.' });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Create a Draft order from one of the caller's templates
// @route POST /api/templates/:id/create-order
export const createOrderFromTemplate = async (req, res) => {
  try {
    const template = await findOwnTemplate(req.params.id, req.user._id);
    if (!template) {
      return res.status(404).json({ success: false, message: 'Template not found' });
    }

    if (!template.items || template.items.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'This template has no items to create an order from.',
      });
    }

    // C1 (review fix): a template must not smuggle arbitrary prices
    // into an order. For NON-staff callers every template line is
    // repriced from the catalog exactly like createOrder (product must
    // exist and be active, price = basePrice with the caller's tier
    // discount, MOQ enforced) — the template's stored unitPrice is
    // ignored. Staff keep the legacy stored-price behaviour below.
    const isStaff = STAFF_ROLES.includes(req.user.role);

    let items;
    let totals;
    if (!isStaff) {
      const tierDiscountPercent = getTierDiscountPercent(req.user.distributorTier || 'Standard');
      items = [];
      let totalQuantity = 0;
      let subtotalAmount = 0;
      let totalAmount = 0;
      let estimatedWeightKg = 0;
      let estimatedCartons = 0;

      for (const rawItem of deepCopyItems(template.items)) {
        const quantity = parseInt(rawItem.quantity, 10);
        if (!quantity || quantity <= 0) {
          return res.status(400).json({
            success: false,
            message: `Invalid quantity for item ${rawItem.productName || rawItem.sku}`,
          });
        }
        const prod = rawItem.product
          ? await Product.findById(rawItem.product).catch(() => null)
          : null;
        if (!prod) {
          return res.status(400).json({
            success: false,
            message: `Template item ${rawItem.productName || rawItem.sku || ''} must reference a valid catalog product.`.trim(),
          });
        }
        if (!isOrderable(prod)) {
          return res.status(400).json({
            success: false,
            message: `Product ${prod.name} is not currently available for ordering.`,
          });
        }
        if (prod.moq && quantity < prod.moq) {
          return res.status(400).json({
            success: false,
            message: `Minimum order quantity for ${prod.name} is ${prod.moq}.`,
          });
        }
        const unitPrice = round2(prod.basePrice * (1 - tierDiscountPercent));
        items.push({
          ...rawItem,
          product: prod._id,
          quantity,
          unitPrice,
          totalPrice: round2(unitPrice * quantity),
          snapshot: {
            ...(rawItem.snapshot || {}),
            basePrice: prod.basePrice,
            weightKg: prod.weightKg || 1.0,
            pcsPerCarton: prod.pcsPerCarton || 20,
            tierDiscountPercent: tierDiscountPercent * 100,
            finishSurcharge: 0,
            laserMarkingCost: 0,
            packagingCost: 0,
          },
        });
        totalQuantity += quantity;
        subtotalAmount += prod.basePrice * quantity;
        totalAmount += unitPrice * quantity;
        estimatedWeightKg += (prod.weightKg || 1.0) * quantity;
        estimatedCartons += Math.ceil(quantity / (prod.pcsPerCarton || 20));
      }

      subtotalAmount = round2(subtotalAmount);
      totalAmount = round2(totalAmount);
      totals = {
        totalQuantity,
        subtotalAmount,
        discountPercent: tierDiscountPercent * 100,
        discountAmount: round2(Math.max(0, subtotalAmount - totalAmount)),
        totalAmount,
        estimatedWeightKg: round2(estimatedWeightKg),
        estimatedCartons,
      };
    } else {
      // Staff: totals are sums of the template's STORED item prices —
      // no catalog or tier repricing (see utils/draftOrder.js).
      items = deepCopyItems(template.items).map((item) => ({
        ...item,
        totalPrice:
          item.totalPrice ?? round2((Number(item.unitPrice) || 0) * (Number(item.quantity) || 0)),
      }));
      const totalQuantity = items.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0);
      const totalAmount = round2(items.reduce((sum, it) => sum + (Number(it.totalPrice) || 0), 0));
      totals = {
        totalQuantity,
        subtotalAmount: totalAmount,
        discountPercent: 0,
        discountAmount: 0,
        totalAmount,
        estimatedWeightKg: 0,
        estimatedCartons: 0,
      };
    }

    const order = await saveDraftOrder({
      userId: req.user._id,
      orderType: 'Order',
      items,
      totals,
      currency: 'USD',
      currencyRate: 1.0,
      incoterm: 'FOB',
      customerDetails: {
        customerName: req.user.customerName,
        businessName: req.user.businessName,
        country: req.user.country,
        phoneNumber: req.user.phoneNumber,
        address: req.user.address,
        email: req.user.email,
      },
      distributorTierSnapshot: req.user.distributorTier || 'Standard',
      updatedBy: req.user.customerName || req.user.username,
      note: `Draft created from template "${template.name}"`,
    });

    logger.info(`Draft order ${order.orderNumber} created from template ${template._id}`, {
      orderId: order._id,
      userId: req.user._id,
    });

    return res.status(201).json({
      success: true,
      message: `Draft order #${order.orderNumber} created from template "${template.name}".`,
      data: order,
      order,
    });
  } catch (error) {
    logger.error('Error creating order from template', { error: error.message });
    return res.status(500).json({ success: false, message: error.message });
  }
};
