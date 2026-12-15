import { Order } from '../models/Order.js';
import { Product } from '../models/Product.js';
import { Invoice } from '../models/Invoice.js';
import { generateOrderPdf } from '../utils/pdfGenerator.js';
import { validateStateTransition, ORDER_STATES } from '../utils/stateMachine.js';
import { logger } from '../utils/logger.js';
import {
  getTierDiscountPercent,
  CURRENCY_RATES,
  getCarrierTrackingUrl,
} from '../utils/pricing.js';
import {
  sendOrderConfirmationEmail,
  sendAdminOrderNotificationEmail,
  sendStatusUpdateEmail,
} from '../utils/emailService.js';
import { calculateInvoiceTotals } from '../utils/taxCalculator.js';
import { createSearchRegex } from '../utils/escapeRegExp.js';
import { generateOrderNumber } from '../utils/idGenerator.js';
import { computeEstimatedShipDate } from '../utils/leadTime.js';
import { createTrackingToken } from '../utils/trackingToken.js';
import { logAudit } from '../utils/audit.js';
import { parsePagination, paginatedResponse } from '../utils/paginate.js';
import {
  enqueueOrderReceived,
  enqueueOrderConfirmed,
  enqueueOrderStatusChanged,
  enqueueOrderShipped,
} from '../services/outbox.js';
import {
  notifyOrderCreated,
  notifyOrderStatusChanged,
  notifyApprovalRequested,
  notifyApprovalDecided,
} from '../services/notify.js';
import { emitWebhookEvent } from '../services/webhooks.js';
import { Company, CompanyMember } from '../models/Company.js';
import { getRates as getFxRates, convert as convertFx } from '../services/fx.js';
import { deepCopyItems, saveDraftOrder } from '../utils/draftOrder.js';

// FEAT-01 (v0.4): comms wiring is failure-isolated, mirroring logAudit —
// an outbox/notification failure must never break the order request.
const safeComms = async (fn, label) => {
  try {
    await fn();
  } catch (err) {
    logger.error(`Comms wiring failed (${label})`, { error: err.message });
  }
};

// Staff roles (mirrors STAFF_ROLES in invoiceController.js / staffRoles in routes):
// holders of these roles act on any user's orders; everyone else ('user'/'buyer')
// may only act on their own.
const STAFF_ROLES = [
  'admin',
  'sales_manager',
  'production_supervisor',
  'qc_inspector',
  'shipping_officer',
  'super_admin',
];


// Order numbers come from the atomic Counter (SEC-12) via
// utils/idGenerator.js — same "HAO-<year>-<6 digits>" /
// "RFQ-<year>-<6 digits>" format as the old random generator.

// @desc Create or Draft a customized order / quotation
// @route POST /api/orders
export const createOrder = async (req, res) => {
  try {
    const {
      items,
      shippingMarks,
      specialInstructions,
      customerDetailsOverride,
      status = ORDER_STATES.SUBMITTED,
      orderType = 'Order',
      incoterm = 'FOB',
      currency = 'USD',
      companyId = null,
    } = req.body;

    const idempotencyKey = req.headers['idempotency-key'] || req.body.idempotencyKey;

    // Check for existing order with same idempotency key
    if (idempotencyKey) {
      const existingOrder = await Order.findOne({ idempotencyKey, user: req.user._id });
      if (existingOrder) {
        logger.info(`Idempotent replay for order #${existingOrder.orderNumber}`, { idempotencyKey });
        return res.status(200).json({
          success: true,
          message: `Order #${existingOrder.orderNumber} already processed.`,
          order: existingOrder,
          isReplay: true,
        });
      }
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Your order must contain at least one item.',
      });
    }

    // FEAT-10 (v0.9): optional company attachment. The caller must be
    // a member of the company; a non-member (or a nonexistent company)
    // gets 404 so company IDs cannot be probed (SEC-01 pattern).
    let company = null;
    if (companyId) {
      company = await Company.findById(companyId).catch(() => null);
      const membership = company
        ? await CompanyMember.findOne({ company: company._id, user: req.user._id })
        : null;
      if (!company || !membership) {
        return res.status(404).json({ success: false, message: 'Company not found' });
      }
    }

    const userTier = req.user.distributorTier || 'Standard';
    const tierDiscountPercent = getTierDiscountPercent(userTier);
    const currencyMultiplier = CURRENCY_RATES[currency] || 1.0;

    // C1 (review fix): pricing is server-side for non-staff callers.
    // A buyer line MUST reference an existing, active catalog product
    // and its price ALWAYS comes from the catalog — the browser-sent
    // unitPrice is ignored. Previously the client price was the default
    // and was only overridden when a product id happened to resolve, so
    // a buyer could order at any price by omitting/bogusing the id.
    // Staff keep the legacy custom-line workflow (no product, explicit
    // price) — their lines are priced by a trusted operator.
    const isStaff = STAFF_ROLES.includes(req.user.role);

    let totalQuantity = 0;
    let subtotalAmount = 0;
    let estimatedWeightKg = 0;
    let estimatedCartons = 0;

    const validatedItems = [];

    for (const item of items) {
      const quantity = parseInt(item.quantity, 10);
      if (!quantity || quantity <= 0) {
        return res.status(400).json({
          success: false,
          message: `Invalid quantity for item ${item.productName || item.sku}`,
        });
      }

      let prod = null;
      if (item.product) {
        prod = await Product.findById(item.product).catch(() => null);
      }

      if (!isStaff) {
        if (!prod) {
          return res.status(400).json({
            success: false,
            message: `Item ${item.productName || item.sku || ''} must reference a valid catalog product.`.trim(),
          });
        }
        if (!prod.isActive) {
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
      }

      // Base pricing & weights: catalog price wins whenever a product
      // resolved (for staff too); the client-sent price is only honoured
      // for staff custom lines without a product.
      let basePriceUsd = Number(item.unitPrice) || 0;
      let weightKg = 1.0;
      let pcsPerCarton = 20;

      if (prod) {
        basePriceUsd = prod.basePrice ?? basePriceUsd;
        weightKg = prod.weightKg || 1.0;
        pcsPerCarton = prod.pcsPerCarton || 20;
      }

      // Apply distributor discount
      const discountedUnitUsd = basePriceUsd * (1 - tierDiscountPercent);
      const convertedUnitPrice = parseFloat((discountedUnitUsd * currencyMultiplier).toFixed(2));
      const itemTotal = parseFloat((convertedUnitPrice * quantity).toFixed(2));

      totalQuantity += quantity;
      subtotalAmount += (basePriceUsd * currencyMultiplier) * quantity;
      estimatedWeightKg += weightKg * quantity;
      estimatedCartons += Math.ceil(quantity / pcsPerCarton);

      validatedItems.push({
        product: prod ? prod._id : null,
        productName: item.productName || 'Hand Tool',
        sku: item.sku || 'N/A',
        size: item.size || 'Standard',
        finish: item.finish || 'Standard',
        color: item.color || 'Standard',
        brand: item.brand || 'H.A. Overseas',
        quantity,
        unitPrice: convertedUnitPrice,
        totalPrice: itemTotal,
        packaging: item.packaging || 'Master Carton',
        customMarking: item.customMarking || '',
        itemNotes: item.itemNotes || '',
        snapshot: {
          basePrice: basePriceUsd,
          weightKg,
          pcsPerCarton,
          tierDiscountPercent: tierDiscountPercent * 100,
          finishSurcharge: 0,
          laserMarkingCost: 0,
          packagingCost: 0,
        },
      });
    }

    const totalAmount = validatedItems.reduce((sum, it) => sum + it.totalPrice, 0);
    const discountAmount = parseFloat(Math.max(0, subtotalAmount - totalAmount).toFixed(2));

    const customerDetails = {
      customerName: customerDetailsOverride?.customerName || req.user.customerName,
      businessName: customerDetailsOverride?.businessName || req.user.businessName,
      country: customerDetailsOverride?.country || req.user.country,
      phoneNumber: customerDetailsOverride?.phoneNumber || req.user.phoneNumber,
      address: customerDetailsOverride?.address || req.user.address,
      email: req.user.email,
    };

    const initialStatus = status === ORDER_STATES.DRAFT ? ORDER_STATES.DRAFT : ORDER_STATES.SUBMITTED;

    // FEAT-10 (v0.9): spend approval is decided from the order's
    // canonical stored total (totalAmount, computed above by the
    // existing pricing path — never recomputed here). A company with
    // spendLimit === null has no approval gate; otherwise an order
    // strictly over the limit starts life 'pending'.
    const storedTotalAmount = parseFloat(totalAmount.toFixed(2));
    const approvalStatus =
      company && company.spendLimit != null && storedTotalAmount > company.spendLimit
        ? 'pending'
        : 'none';

    // SEC-12: generate the order number from the atomic counter and
    // save; on a duplicate-key error (11000 — e.g. a legacy random
    // number already occupies the next counter slot) draw the next
    // counter value and retry, up to 5 attempts.
    let order = null;
    let orderNumber = null;
    const MAX_SAVE_ATTEMPTS = 5;
    for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt += 1) {
      orderNumber = await generateOrderNumber(orderType);
      order = new Order({
        orderNumber,
      orderType,
      user: req.user._id,
      customerDetails,
      items: validatedItems,
      totalQuantity,
      subtotalAmount: parseFloat(subtotalAmount.toFixed(2)),
      discountPercent: tierDiscountPercent * 100,
      discountAmount,
      totalAmount: parseFloat(totalAmount.toFixed(2)),
      company: company ? company._id : null,
      approvalStatus,
      distributorTierSnapshot: userTier,
      currency,
      currencyRate: currencyMultiplier,
      incoterm,
      estimatedWeightKg: parseFloat(estimatedWeightKg.toFixed(2)),
      estimatedCartons,
      shippingMarks: shippingMarks || '',
      specialInstructions: specialInstructions || '',
      status: initialStatus,
      idempotencyKey: idempotencyKey || null,
      timeline: [
        {
          status: initialStatus,
          updatedBy: req.user.customerName || req.user.username,
          updatedAt: new Date(),
          note:
            initialStatus === ORDER_STATES.DRAFT
              ? 'Draft saved'
              : orderType === 'Quote'
              ? 'Quotation RFQ submitted by buyer'
              : 'Order submitted online by buyer',
        },
      ],
      });
      try {
        await order.save();
        break;
      } catch (saveError) {
        const isDuplicateKey = saveError?.code === 11000;
        if (!isDuplicateKey || attempt === MAX_SAVE_ATTEMPTS - 1) throw saveError;
        logger.warn(`Duplicate order number ${orderNumber} (attempt ${attempt + 1}); retrying with next counter value`);
      }
    }

    logger.info(`New ${orderType} created: ${orderNumber} [${initialStatus}]`, {
      orderId: order._id,
      userId: req.user._id,
      totalAmount,
    });

    // FEAT-15 (v1.0): public-API webhook (never throws — failure-isolated).
    await emitWebhookEvent(order.user, 'order.created', {
      orderId: order._id.toString(),
      orderNumber: order.orderNumber,
      orderType: order.orderType,
      status: order.status,
      totalAmount: order.totalAmount,
      totalQuantity: order.totalQuantity,
      currency: order.currency,
    });

    // Trigger transactional emails asynchronously
    if (initialStatus === ORDER_STATES.SUBMITTED) {
      sendOrderConfirmationEmail({ order, user: req.user }).catch((err) =>
        logger.error('Failed to send confirmation email', { error: err.message })
      );
      sendAdminOrderNotificationEmail({ order }).catch((err) =>
        logger.error('Failed to send admin order notification', { error: err.message })
      );
      // FEAT-01: outbox email + in-app notification, same condition as
      // the direct confirmation email above (non-Draft submissions).
      await safeComms(() => enqueueOrderReceived(order, req.user), 'enqueueOrderReceived');
      await safeComms(() => notifyOrderCreated(order), 'notifyOrderCreated');

      // FEAT-10 (v0.9): an over-limit company order needs approval —
      // notify every approver/owner member except the order's creator.
      if (approvalStatus === 'pending' && company) {
        const approverMembers = await CompanyMember.find({
          company: company._id,
          role: { $in: ['approver', 'owner'] },
          user: { $ne: req.user._id },
        });
        await safeComms(
          () => notifyApprovalRequested(order, approverMembers.map((m) => m.user)),
          'notifyApprovalRequested'
        );
      }
    }

    return res.status(201).json({
      success: true,
      message:
        initialStatus === ORDER_STATES.DRAFT
          ? `Draft order #${orderNumber} saved successfully.`
          : orderType === 'Quote'
          ? `Quotation request #${orderNumber} submitted! Our export desk will issue a formal quote.`
          : `Order #${orderNumber} submitted successfully! Our export desk will review your specifications.`,
      order,
    });
  } catch (error) {
    logger.error('Error creating order', { error: error.message });
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Reorder — copy an existing order into a fresh Draft
// @route POST /api/orders/:id/reorder
export const reorderOrder = async (req, res) => {
  try {
    const source = await Order.findById(req.params.id).catch(() => null);
    if (!source) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // SEC-01: a non-staff user may only reorder their own orders;
    // another buyer's order is reported as 404 (not 403). Staff may
    // reorder any order.
    const isStaff = STAFF_ROLES.includes(req.user.role);
    if (!isStaff && source.user.toString() !== req.user._id.toString()) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // Owner decision: the new Draft belongs to the SOURCE order's owner
    // (not the requester). For a buyer reordering their own order the
    // two are identical; for staff reordering on a buyer's behalf the
    // draft must land in the buyer's account, not the staff member's.
    // Items and totals are copied as stored — no catalog/tier repricing
    // (see utils/draftOrder.js). A Draft has no invoice side effects:
    // invoices are only generated on the Confirmed transition.
    const newOrder = await saveDraftOrder({
      userId: source.user,
      orderType: source.orderType,
      items: deepCopyItems(source.items),
      totals: {
        totalQuantity: source.totalQuantity,
        subtotalAmount: source.subtotalAmount,
        discountPercent: source.discountPercent,
        discountAmount: source.discountAmount,
        totalAmount: source.totalAmount,
        estimatedWeightKg: source.estimatedWeightKg,
        estimatedCartons: source.estimatedCartons,
      },
      currency: source.currency,
      currencyRate: source.currencyRate,
      incoterm: source.incoterm,
      customerDetails: source.customerDetails
        ? {
            customerName: source.customerDetails.customerName,
            businessName: source.customerDetails.businessName,
            country: source.customerDetails.country,
            phoneNumber: source.customerDetails.phoneNumber,
            address: source.customerDetails.address,
            email: source.customerDetails.email,
          }
        : undefined,
      distributorTierSnapshot: source.distributorTierSnapshot,
      updatedBy: req.user.customerName || req.user.username,
      note: `Reordered from order #${source.orderNumber} — draft saved`,
    });

    logger.info(`Order #${source.orderNumber} reordered as draft #${newOrder.orderNumber}`, {
      orderId: newOrder._id,
      sourceOrderId: source._id,
      userId: req.user._id,
    });

    return res.status(201).json({
      success: true,
      message: `Draft order #${newOrder.orderNumber} created from order #${source.orderNumber}.`,
      data: newOrder,
      order: newOrder,
    });
  } catch (error) {
    logger.error('Error reordering order', { error: error.message });
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Convert Quote to Confirmed Order
// @route POST /api/orders/:id/convert-quote
export const convertQuoteToOrder = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Quotation not found' });
    }

    if (order.orderType !== 'Quote') {
      return res.status(400).json({ success: false, message: 'This document is already an Order.' });
    }

    order.orderType = 'Order';
    order.status = ORDER_STATES.CONFIRMED;
    order.timeline.push({
      status: ORDER_STATES.CONFIRMED,
      updatedBy: req.user.customerName || req.user.username,
      updatedAt: new Date(),
      note: 'Quotation converted to binding Confirmed Order by Export Admin',
    });

    await order.save();

    sendStatusUpdateEmail({
      order,
      user: order.user,
      newStatus: ORDER_STATES.CONFIRMED,
      note: 'Your quotation has been approved and converted to a Confirmed Order.',
    }).catch((err) => logger.error('Quote conversion email failed', { error: err.message }));

    // FEAT-01: outbox confirmation email for the converted order.
    await safeComms(() => enqueueOrderConfirmed(order, order.user), 'enqueueOrderConfirmed');

    return res.status(200).json({
      success: true,
      message: `Quotation #${order.orderNumber} successfully converted to Confirmed Order!`,
      order,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Get logged-in user orders
// @route GET /api/orders/my-orders
export const getMyOrders = async (req, res) => {
  try {
    const { includeDrafts, orderType } = req.query;
    const filter = { user: req.user._id };

    if (!includeDrafts || includeDrafts === 'false') {
      filter.status = { $ne: ORDER_STATES.DRAFT };
    }

    if (orderType && orderType !== 'All') {
      filter.orderType = orderType;
    }

    // QOL-12: standard paginated envelope (was {success,count,data} with
    // no pagination). Same filter and ordering as before.
    const { page, limit, skip } = parsePagination(req);
    const [orders, total] = await Promise.all([
      Order.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
      Order.countDocuments(filter),
    ]);
    return paginatedResponse(res, { items: orders, total, page, limit });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Get Buyer Analytics Summary
// @route GET /api/orders/buyer-analytics
export const getBuyerAnalytics = async (req, res) => {
  try {
    const userId = req.user._id;

    const orders = await Order.find({
      user: userId,
      status: { $ne: ORDER_STATES.DRAFT },
    });

    const totalOrders = orders.length;
    const activeProduction = orders.filter((o) =>
      ['Confirmed', 'In Production', 'Quality Check'].includes(o.status)
    ).length;
    const totalSpend = orders
      .filter((o) => o.status !== ORDER_STATES.CANCELLED)
      .reduce((sum, o) => sum + (o.totalAmount || 0), 0);
    const totalUnits = orders
      .filter((o) => o.status !== ORDER_STATES.CANCELLED)
      .reduce((sum, o) => sum + (o.totalQuantity || 0), 0);

    return res.status(200).json({
      success: true,
      analytics: {
        totalOrders,
        activeProduction,
        totalSpendUsd: parseFloat(totalSpend.toFixed(2)),
        totalUnitsExported: totalUnits,
        distributorTier: req.user.distributorTier || 'Standard',
        tierDiscountPercent: getTierDiscountPercent(req.user.distributorTier) * 100,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Get user active draft order if any
// @route GET /api/orders/draft
export const getActiveDraft = async (req, res) => {
  try {
    const draft = await Order.findOne({
      user: req.user._id,
      status: ORDER_STATES.DRAFT,
    }).sort({ updatedAt: -1 });

    return res.status(200).json({
      success: true,
      draft: draft || null,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Get single order by ID
// @route GET /api/orders/:id
export const getOrderById = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id).populate('user', 'username email customerName businessName distributorTier');
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const orderUserId = order.user?._id ? order.user._id.toString() : order.user?.toString();
    const reqUserId = req.user?._id?.toString();
    const isStaff = STAFF_ROLES.includes(req.user.role);

    if (orderUserId !== reqUserId && !isStaff) {
      return res.status(403).json({ success: false, message: 'Not authorized to view this order' });
    }

    // FEAT-09 (v0.7): estimatedShipDate is computed at serialization
    // time for the detail response only — never stored, never part of
    // totals, and not added to any list endpoint.
    const data = order.toObject();
    const estimatedShipDate = await computeEstimatedShipDate(order);
    data.estimatedShipDate = estimatedShipDate ? estimatedShipDate.toISOString() : null;

    return res.status(200).json({ success: true, data });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Get all orders (Admin & Staff)
// @route GET /api/orders
export const getAllOrders = async (req, res) => {
  try {
    const { status, search, incoterm, orderType } = req.query;
    const filter = {};

    if (status && status !== 'All') {
      filter.status = status;
    } else {
      filter.status = { $ne: ORDER_STATES.DRAFT };
    }

    if (orderType && orderType !== 'All') {
      filter.orderType = orderType;
    }

    if (incoterm && incoterm !== 'All') {
      filter.incoterm = incoterm;
    }

    if (search) {
      const searchRegex = createSearchRegex(search);
      filter.$or = [
        { orderNumber: searchRegex },
        { 'customerDetails.customerName': searchRegex },
        { 'customerDetails.businessName': searchRegex },
        { 'customerDetails.country': searchRegex },
        { trackingNumber: searchRegex },
      ];
    }

    const pageNum = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 100));
    const skip = (pageNum - 1) * limitNum;

    const [orders, total] = await Promise.all([
      Order.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .populate('user', 'username email customerName businessName distributorTier'),
      Order.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      count: orders.length,
      total,
      page: pageNum,
      limit: limitNum,
      data: orders,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Update Order Status with State Machine Guard
// @route PATCH /api/orders/:id/status
export const updateOrderStatus = async (req, res) => {
  try {
    const { status, note, adminNotes, cancellationReason, trackingNumber, carrierName } = req.body;
    const order = await Order.findById(req.params.id);

    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // SEC-01: ownership check BEFORE state-transition validation. Non-staff
    // users may only transition their own orders; another user's order is
    // reported as 404 (not 403) so order IDs cannot be probed.
    const isStaff = STAFF_ROLES.includes(req.user.role);
    if (!isStaff && order.user.toString() !== req.user._id.toString()) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // FEAT-10 (v0.9): company spend-approval guard. An order whose
    // approval is still 'pending' — or was 'rejected' — cannot be
    // Confirmed; approval must be resolved first via
    // POST /api/orders/:id/approve|reject-approval. Every other
    // transition, and orders with approvalStatus 'none'/'approved',
    // are unaffected.
    if (
      status === ORDER_STATES.CONFIRMED &&
      (order.approvalStatus === 'pending' || order.approvalStatus === 'rejected')
    ) {
      return res.status(422).json({
        success: false,
        code: 'APPROVAL_REQUIRED',
        message:
          order.approvalStatus === 'rejected'
            ? `Order #${order.orderNumber} was rejected in company approval and cannot be confirmed.`
            : `Order #${order.orderNumber} exceeds the company spend limit and requires approval before it can be confirmed.`,
      });
    }

    // SEC-10: remember the pre-transition status for the audit row.
    const previousStatus = order.status;

    if (status) {
      const validation = validateStateTransition(
        order.status,
        status,
        req.user.role,
        cancellationReason
      );

      if (!validation.valid) {
        logger.warn(`Illegal order transition attempt for #${order.orderNumber}`, {
          from: order.status,
          to: status,
          role: req.user.role,
          error: validation.error,
        });
        return res.status(400).json({
          success: false,
          message: validation.error,
        });
      }

      order.status = status;

      if (status === ORDER_STATES.CANCELLED) {
        order.cancellationReason = cancellationReason;
      }

      if (trackingNumber) {
        order.trackingNumber = trackingNumber;
        order.carrierName = carrierName || 'Freight Carrier';
        order.trackingUrl = getCarrierTrackingUrl(order.carrierName, trackingNumber);
      }

      order.timeline.push({
        status,
        updatedBy: req.user.customerName || req.user.username,
        updatedAt: new Date(),
        note: note || (status === ORDER_STATES.CANCELLED ? `Order cancelled: ${cancellationReason}` : `Status updated to ${status}`),
      });
    }

    if (adminNotes !== undefined) {
      order.adminNotes = adminNotes;
    }

    await order.save();

    // FEAT-04 (v0.5): lock the FX rate when an order transitions INTO
    // Confirmed. Additive snapshot only (fxRateLocked / baseCurrency /
    // baseTotal) — no existing total is recomputed. Failure-isolated:
    // an FX failure must never break order confirmation, so any error
    // is logged and the confirmation continues without lock fields.
    if (status === ORDER_STATES.CONFIRMED && previousStatus !== ORDER_STATES.CONFIRMED) {
      try {
        const { rates } = await getFxRates();
        const orderCurrency = order.currency || 'USD';
        const lockedRate =
          orderCurrency === 'USD' ? 1 : convertFx(1, orderCurrency, 'USD', rates);
        order.fxRateLocked = lockedRate;
        order.baseCurrency = 'USD';
        order.baseTotal = parseFloat(
          convertFx(order.totalAmount || 0, orderCurrency, 'USD', rates).toFixed(2)
        );
        await order.save();
      } catch (fxErr) {
        logger.error('FX rate lock failed on order confirmation', {
          error: fxErr.message,
          orderId: order._id,
        });
      }
    }

    // SEC-10: audit the status transition (only when one happened)
    if (status && status !== previousStatus) {
      await logAudit(req, {
        action: 'order.status.change',
        entityType: 'Order',
        entityId: order._id,
        before: { status: previousStatus },
        after: { status: order.status },
      });

      // FEAT-01: outbox email + in-app notification for the transition;
      // a move to Shipped additionally enqueues the shipped email
      // (carrier + tracking are on the order by this point).
      await safeComms(
        () => enqueueOrderStatusChanged(order, order.user, order.status),
        'enqueueOrderStatusChanged'
      );
      await safeComms(
        () => notifyOrderStatusChanged(order, order.status),
        'notifyOrderStatusChanged'
      );
      if (order.status === ORDER_STATES.SHIPPED) {
        await safeComms(() => enqueueOrderShipped(order, order.user), 'enqueueOrderShipped');
      }

      // FEAT-15 (v1.0): public-API webhooks (emit never throws).
      const statusSummary = {
        orderId: order._id.toString(),
        orderNumber: order.orderNumber,
        from: previousStatus,
        to: order.status,
      };
      await emitWebhookEvent(order.user, 'order.status_changed', statusSummary);
      if (order.status === ORDER_STATES.CONFIRMED) {
        await emitWebhookEvent(order.user, 'order.confirmed', statusSummary);
      }
    }

    logger.info(`Order #${order.orderNumber} status transitioned to [${order.status}]`, {
      orderId: order._id,
      updatedBy: req.user.username,
    });

// Helper to automatically generate or link native Invoice record
const ensureOrderInvoice = async (order) => {
  let existingInvoice = await Invoice.findOne({ order: order._id });
  if (existingInvoice) {
    return {
      invoiceId: existingInvoice.invoiceNumber,
      pdfUrl: `/api/invoices/${existingInvoice._id}/pdf`,
      status: existingInvoice.status,
      isPending: false,
      lastAttemptAt: new Date(),
      error: null,
    };
  }

  const itemsToProcess = (order.items || []).map((it) => ({
    product: it.product || null,
    productName: it.productName,
    sku: it.sku,
    description: `${it.productName} (${it.sku}) - ${it.size}, ${it.finish}, ${it.color}`,
    hsnCode: '8205.59',
    quantity: it.quantity,
    unit: 'PCS',
    unitPrice: it.unitPrice,
    discountPercent: it.snapshot?.tierDiscountPercent || 0,
    taxRate: 0,
  }));

  const calculation = calculateInvoiceTotals({
    items: itemsToProcess,
    docType: 'standard_invoice',
    currency: order.currency || 'USD',
    discountType: 'amount',
    discountValue: order.discountAmount || 0,
    taxRate: 0,
    senderStateCode: '03',
    recipientStateCode: '',
  });

  const invoiceNumber = `INV-${order.orderNumber}`;
  const invoice = new Invoice({
    invoiceNumber,
    docType: 'standard_invoice',
    status: 'sent',
    order: order._id,
    user: order.user,
    customerDetails: {
      customerName: order.customerDetails?.customerName || 'Export Buyer',
      businessName: order.customerDetails?.businessName || '',
      country: order.customerDetails?.country || '',
      phoneNumber: order.customerDetails?.phoneNumber || '',
      address: order.customerDetails?.address || '',
      email: order.customerDetails?.email || '',
      taxId: '',
      stateCode: '',
    },
    items: calculation.items,
    currency: order.currency || 'USD',
    incoterm: order.incoterm || 'FOB',
    totalQuantity: calculation.totalQty,
    subtotal: calculation.subtotal,
    discountType: 'amount',
    discountValue: order.discountAmount || 0,
    discountAmount: calculation.discountAmount,
    taxableAmount: calculation.taxableAmount,
    taxRate: 0,
    taxAmount: 0,
    grandTotal: calculation.grandTotal,
    amountPaid: 0,
    balanceDue: calculation.grandTotal,
    totalInWords: calculation.totalInWords,
    shippingMarks: order.shippingMarks || '',
  });

  await invoice.save();

  return {
    invoiceId: invoice.invoiceNumber,
    pdfUrl: `/api/invoices/${invoice._id}/pdf`,
    status: invoice.status,
    isPending: false,
    lastAttemptAt: new Date(),
    error: null,
  };
};

    // Trigger native Invoice generation on Confirmed status
    if (status === ORDER_STATES.CONFIRMED) {
      ensureOrderInvoice(order)
        .then(async (invResult) => {
          order.invoice = invResult;
          await order.save();
          logger.info(`Native invoice generated for #${order.orderNumber}: ${invResult.invoiceId}`);
        })
        .catch((err) => {
          logger.warn(`Failed to auto-generate native invoice for #${order.orderNumber}`, { error: err.message });
        });
    }

    if (status) {
      sendStatusUpdateEmail({
        order,
        user: order.user,
        newStatus: order.status,
        note,
      }).catch((err) =>
        logger.error('Failed to send status update email', { error: err.message })
      );
    }

    return res.status(200).json({
      success: true,
      message: `Order status updated to ${order.status}`,
      data: order,
    });
  } catch (error) {
    logger.error('Error updating order status', { error: error.message });
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Retry pending invoice synchronization (Admin & Background job)
// @route POST /api/orders/:id/retry-invoice
export const retryInvoiceSync = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const invResult = await ensureOrderInvoice(order);
    order.invoice = invResult;
    await order.save();

    return res.status(200).json({
      success: true,
      message: 'Native commercial invoice generated and synchronized successfully!',
      invoice: order.invoice,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Download Order PDF Proforma / Purchase Order Sheet
// @route GET /api/orders/:id/pdf
export const downloadOrderPdf = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const orderUserId = order.user?._id ? order.user._id.toString() : order.user?.toString();
    const reqUserId = req.user?._id?.toString();
    const isStaff = STAFF_ROLES.includes(req.user.role);

    if (orderUserId !== reqUserId && !isStaff) {
      return res.status(403).json({ success: false, message: 'Not authorized to download this order PDF' });
    }

    const pdfBuffer = await generateOrderPdf(order);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="HAO_Order_${order.orderNumber}.pdf"`
    );
    return res.send(pdfBuffer);
  } catch (error) {
    logger.error('PDF Generation Error', { error: error.message });
    return res.status(500).json({ success: false, message: 'Error generating PDF proforma: ' + error.message });
  }
};

// @desc Get Revenue and Order Statistics (Admin & Staff)
// @route GET /api/orders/stats/overview
export const getOrderStats = async (req, res) => {
  try {
    const totalOrders = await Order.countDocuments({ status: { $ne: ORDER_STATES.DRAFT }, orderType: 'Order' });
    const totalQuotes = await Order.countDocuments({ orderType: 'Quote' });
    const submittedOrders = await Order.countDocuments({ status: ORDER_STATES.SUBMITTED });
    const inProductionOrders = await Order.countDocuments({ status: ORDER_STATES.IN_PRODUCTION });
    const shippedOrders = await Order.countDocuments({ status: ORDER_STATES.SHIPPED });
    const closedOrders = await Order.countDocuments({ status: ORDER_STATES.CLOSED });

    const totalRevenueAgg = await Order.aggregate([
      { $match: { status: { $nin: [ORDER_STATES.DRAFT, ORDER_STATES.CANCELLED] }, orderType: 'Order' } },
      { $group: { _id: null, total: { $sum: '$totalAmount' }, totalUnits: { $sum: '$totalQuantity' } } },
    ]);

    const revenueByCurrency = await Order.aggregate([
      { $match: { status: { $nin: [ORDER_STATES.DRAFT, ORDER_STATES.CANCELLED] }, orderType: 'Order' } },
      { $group: { _id: { $ifNull: ['$currency', 'USD'] }, total: { $sum: '$totalAmount' } } },
    ]);
    const pendingApprovals = await Order.countDocuments({ approvalStatus: 'pending' });
    const overdueAgg = await Invoice.aggregate([
      { $match: { status: 'overdue' } },
      { $group: { _id: null, count: { $sum: 1 }, total: { $sum: '$balanceDue' } } },
    ]);
    const revenue = totalRevenueAgg[0]?.total || 0;
    const units = totalRevenueAgg[0]?.totalUnits || 0;

    return res.status(200).json({
      success: true,
      stats: {
        totalOrders,
        totalQuotes,
        submittedOrders,
        inProductionOrders,
        shippedOrders,
        closedOrders,
        totalRevenueUsd: parseFloat(revenue.toFixed(2)),
        totalUnitsExported: units,
        revenueByCurrency: Object.fromEntries(revenueByCurrency.map((r) => [r._id, parseFloat(r.total.toFixed(2))])),
        pendingApprovals,
        overdueInvoices: { count: overdueAgg[0]?.count || 0, total: parseFloat((overdueAgg[0]?.total || 0).toFixed(2)) },
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// FEAT-10 (v0.9): shared loader for the company spend-approval
// decision endpoints. Sends the error response and returns null when
// the caller may not decide: order missing / no company / approval not
// pending → 400/404 as below; not a company member → 404 (SEC-01
// pattern, don't leak); member without approver/owner role → 403;
// the order's own creator → 403 (no self-approval).
const loadApprovableOrder = async (req, res) => {
  const order = await Order.findById(req.params.id).catch(() => null);
  if (!order) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return null;
  }
  if (!order.company || order.approvalStatus !== 'pending') {
    res.status(400).json({
      success: false,
      message: 'This order is not awaiting company approval.',
    });
    return null;
  }
  const membership = await CompanyMember.findOne({
    company: order.company,
    user: req.user._id,
  });
  if (!membership) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return null;
  }
  if (!['approver', 'owner'].includes(membership.role)) {
    res.status(403).json({
      success: false,
      message: 'Only company approvers or owners can decide spend approvals.',
    });
    return null;
  }
  if (order.user.toString() === req.user._id.toString()) {
    res.status(403).json({
      success: false,
      message: 'You cannot approve your own order.',
    });
    return null;
  }
  return order;
};

// @desc Approve a company order that is pending spend approval
// @route POST /api/orders/:id/approve
export const approveOrder = async (req, res) => {
  try {
    const order = await loadApprovableOrder(req, res);
    if (!order) return;

    order.approvalStatus = 'approved';
    order.approvalBy = req.user._id;
    order.approvalAt = new Date();
    order.approvalReason = '';
    await order.save();

    await logAudit(req, {
      action: 'order.approval.approve',
      entityType: 'Order',
      entityId: order._id,
      before: { approvalStatus: 'pending' },
      after: { approvalStatus: 'approved', approvalBy: req.user._id.toString() },
    });
    await safeComms(() => notifyApprovalDecided(order, 'approved'), 'notifyApprovalDecided');

    return res.status(200).json({
      success: true,
      message: `Order #${order.orderNumber} approved.`,
      data: order,
      order,
    });
  } catch (error) {
    logger.error('Error approving order', { error: error.message });
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Reject a company order that is pending spend approval
// @route POST /api/orders/:id/reject-approval
export const rejectOrderApproval = async (req, res) => {
  try {
    const { reason } = req.body || {};
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ success: false, message: 'A reason is required to reject an approval.' });
    }

    const order = await loadApprovableOrder(req, res);
    if (!order) return;

    order.approvalStatus = 'rejected';
    order.approvalBy = req.user._id;
    order.approvalAt = new Date();
    order.approvalReason = String(reason).trim();
    await order.save();

    await logAudit(req, {
      action: 'order.approval.reject',
      entityType: 'Order',
      entityId: order._id,
      before: { approvalStatus: 'pending' },
      after: { approvalStatus: 'rejected', approvalBy: req.user._id.toString(), approvalReason: order.approvalReason },
    });
    await safeComms(() => notifyApprovalDecided(order, 'rejected'), 'notifyApprovalDecided');

    return res.status(200).json({
      success: true,
      message: `Order #${order.orderNumber} approval rejected.`,
      data: order,
      order,
    });
  } catch (error) {
    logger.error('Error rejecting order approval', { error: error.message });
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Get a shareable public tracking link for an order (FEAT-06, v0.6)
// @route GET /api/orders/:id/tracking-link
export const getOrderTrackingLink = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id).catch(() => null);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // SEC-01: owner or staff only; another buyer gets a 404 (not 403),
    // mirroring reorderOrder.
    const isStaff = STAFF_ROLES.includes(req.user.role);
    if (!isStaff && order.user.toString() !== req.user._id.toString()) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const { token, expiresAt } = createTrackingToken(order._id);

    // CLIENT_URL is the deployed frontend origin; when it is unset
    // (e.g. in tests) fall back to a relative path so the link is
    // still usable by whatever host serves the frontend.
    const base = (process.env.CLIENT_URL || '').replace(/\/$/, '');
    const url = base ? `${base}/track/${token}` : `/track/${token}`;

    return res.status(200).json({ success: true, data: { token, url, expiresAt } });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Validate bulk rows (sku, quantity) against the catalog; creates nothing
// @route POST /api/orders/bulk-validate
export const bulkValidateRows = async (req, res) => {
  try {
    const { rows } = req.body;
    const products = await Product.find({ sku: { $in: rows.map((r) => r.sku) }, isActive: true });
    const bySku = new Map(products.map((p) => [p.sku, p]));
    const items = [];
    const errors = [];
    rows.forEach((r, i) => {
      const p = bySku.get(r.sku);
      if (!p) return errors.push({ row: i + 1, sku: r.sku, message: 'Unknown or inactive SKU' });
      if (p.moq && r.quantity < p.moq) {
        return errors.push({ row: i + 1, sku: r.sku, message: `Minimum order quantity is ${p.moq}` });
      }
      items.push({ product: p._id, productName: p.name, sku: p.sku, quantity: r.quantity, unitPrice: p.basePrice });
    });
    return res.status(200).json({ success: true, items, errors });
  } catch (error) {
    logger.error('Error validating bulk rows', { error: error.message });
    return res.status(500).json({ success: false, message: error.message });
  }
};