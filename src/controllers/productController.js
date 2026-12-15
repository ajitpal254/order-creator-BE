import { Product } from '../models/Product.js';
import { createSearchRegex } from '../utils/escapeRegExp.js';
import { logAudit } from '../utils/audit.js';
import { parsePagination, paginatedResponse } from '../utils/paginate.js';

// Small before/after snapshot for audit rows (SEC-10) — enough to see
// what changed without duplicating the whole document.
const productSnapshot = (p) =>
  p ? { name: p.name, sku: p.sku, category: p.category, basePrice: p.basePrice } : null;

// FEAT-09 (v0.7): inventory fields may arrive as JSON strings via
// FormData, so accept either form before validating.
const parseJsonish = (val) => {
  if (typeof val === 'string') {
    try {
      return JSON.parse(val);
    } catch {
      return val;
    }
  }
  return val;
};

const isBlank = (val) => val === undefined || val === null || val === '';

// Returns an error message string, or null when the FEAT-09 inventory
// fields present on `body` are all valid. Explicit checks (rather than
// relying on Mongoose validators) keep the failure a 400 in the
// controllers' existing style — updateProduct does not run validators.
const validateInventoryFields = (body) => {
  for (const field of ['leadTimeDays', 'stockQuantity']) {
    if (isBlank(body[field])) continue;
    const num = Number(body[field]);
    if (!Number.isFinite(num) || num < 0) {
      return `${field} must be a non-negative number.`;
    }
  }
  if (!isBlank(body.priceBreaks)) {
    const breaks = parseJsonish(body.priceBreaks);
    if (!Array.isArray(breaks)) {
      return 'priceBreaks must be an array of { minQty, unitPrice } entries.';
    }
    for (const entry of breaks) {
      if (!entry || typeof entry !== 'object') {
        return 'priceBreaks must be an array of { minQty, unitPrice } entries.';
      }
      const minQty = Number(entry.minQty);
      const unitPrice = Number(entry.unitPrice);
      if (!Number.isFinite(minQty) || minQty < 1) {
        return 'Each price break requires a minQty of at least 1.';
      }
      if (!Number.isFinite(unitPrice) || unitPrice < 0) {
        return 'Each price break requires a non-negative unitPrice.';
      }
    }
  }
  return null;
};

// Normalise priceBreaks to plain { minQty, unitPrice } numbers.
// Returns undefined when the field was not supplied at all.
const normalizePriceBreaks = (val) => {
  if (isBlank(val)) return undefined;
  const breaks = parseJsonish(val);
  if (!Array.isArray(breaks)) return undefined;
  return breaks.map((entry) => ({
    minQty: Number(entry.minQty),
    unitPrice: Number(entry.unitPrice),
  }));
};

// Public URL for an uploaded file: the storage service's URL when the
// upload went through it (local driver returns /uploads/<key>, exactly
// the historical shape), falling back to the legacy local path.
const uploadedFileUrl = (file) => file.storageUrl || `/uploads/${file.filename}`;

// @desc Get all products with filters
// @route GET /api/products
export const getProducts = async (req, res) => {
  try {
    const { category, subCategory, brand, finish, search } = req.query;
    const filter = { 
      isActive: true,
      sku: { $exists: true, $ne: null }
    };

    if (category && category !== 'All') {
      filter.category = category;
    }
    if (subCategory) {
      filter.subCategory = subCategory;
    }
    if (brand && brand !== 'All') {
      filter.allowedBrands = brand;
    }
    if (finish && finish !== 'All') {
      filter.allowedFinishes = finish;
    }
    if (search) {
      const searchRegex = createSearchRegex(search);
      filter.$or = [
        { name: searchRegex },
        { sku: searchRegex },
        { description: searchRegex },
        { category: searchRegex },
      ];
    }

    // QOL-12: standard envelope via the shared helper (same defaults/caps
    // as before: page >= 1, limit default 100, cap 100). The old `pages`
    // field is dropped in favour of the standard `count`/`limit` fields.
    const { page, limit, skip } = parsePagination(req);
    const [products, total] = await Promise.all([
      Product.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
      Product.countDocuments(filter),
    ]);

    return paginatedResponse(res, { items: products, total, page, limit });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Category tree built from active products (name, count, sub-categories)
// @route GET /api/products/categories
export const getCategoryTree = async (req, res) => {
  try {
    const rows = await Product.aggregate([
      { $match: { isActive: true, sku: { $exists: true, $ne: null } } },
      { $group: { _id: { c: '$category', s: '$subCategory' }, count: { $sum: 1 } } },
    ]);
    const tree = new Map();
    for (const { _id, count } of rows) {
      const node = tree.get(_id.c) || { name: _id.c, count: 0, subCategories: [] };
      node.count += count;
      if (_id.s) node.subCategories.push({ name: _id.s, count });
      tree.set(_id.c, node);
    }
    const byName = (a, b) => a.name.localeCompare(b.name);
    const data = [...tree.values()].sort(byName);
    data.forEach((n) => n.subCategories.sort(byName));
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Get single product
// @route GET /api/products/:id
export const getProductById = async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    return res.status(200).json({ success: true, data: product });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Create a new product (Admin)
// @route POST /api/products
export const createProduct = async (req, res) => {
  try {
    const {
      name,
      sku,
      category,
      description,
      basePrice,
      currency,
      moq,
      weightKg,
      pcsPerCarton,
      allowedSizes,
      allowedFinishes,
      allowedColors,
      allowedBrands,
      specifications,
      images,
      leadTimeDays,
      stockQuantity,
      availabilityNote,
      priceBreaks,
    } = req.body;

    const inventoryError = validateInventoryFields(req.body);
    if (inventoryError) {
      return res.status(400).json({ success: false, message: inventoryError });
    }

    if (!name || !sku || !category) {
      return res.status(400).json({
        success: false,
        message: 'Product Name, SKU, and Category are mandatory.',
      });
    }

    const existing = await Product.findOne({ sku: sku.toUpperCase().trim() });
    if (existing) {
      return res.status(400).json({
        success: false,
        message: `Product SKU "${sku}" already exists.`,
      });
    }

    // Process uploaded files if any
    let finalImages = Array.isArray(images) ? [...images] : [];
    if (req.files && req.files.length > 0) {
      const uploadedUrls = req.files.map(uploadedFileUrl);
      finalImages = [...finalImages, ...uploadedUrls];
    }

    // Parse array/JSON fields if sent via FormData
    const parseField = (val) => {
      if (typeof val === 'string') {
        try {
          return JSON.parse(val);
        } catch {
          return val.split(',').map((s) => s.trim()).filter(Boolean);
        }
      }
      return val || [];
    };

    const product = new Product({
      name: name.trim(),
      sku: sku.toUpperCase().trim(),
      category: category.trim(),
      description: description || '',
      basePrice: Number(basePrice) || 0,
      currency: currency || 'USD',
      moq: Number(moq) || 50,
      weightKg: Number(weightKg) || 1,
      pcsPerCarton: Number(pcsPerCarton) || 20,
      allowedSizes: parseField(allowedSizes),
      allowedFinishes: parseField(allowedFinishes),
      allowedColors: parseField(allowedColors),
      allowedBrands: parseField(allowedBrands),
      specifications: parseField(specifications),
      leadTimeDays: isBlank(leadTimeDays) ? null : Number(leadTimeDays),
      stockQuantity: isBlank(stockQuantity) ? null : Number(stockQuantity),
      availabilityNote: typeof availabilityNote === 'string' ? availabilityNote.trim() : '',
      priceBreaks: normalizePriceBreaks(priceBreaks) ?? [],
      images: finalImages.length > 0 ? finalImages : ['https://images.unsplash.com/photo-1581092160607-ee22621dd758?auto=format&fit=crop&w=800&q=80'],
    });

    await product.save();

    // SEC-10: audit the creation
    await logAudit(req, {
      action: 'product.create',
      entityType: 'Product',
      entityId: product._id,
      before: null,
      after: productSnapshot(product),
    });

    return res.status(201).json({
      success: true,
      message: 'Product created successfully',
      data: product,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Update product (Admin)
// @route PUT /api/products/:id
export const updateProduct = async (req, res) => {
  try {
    const parseField = (val) => {
      if (typeof val === 'string') {
        try {
          return JSON.parse(val);
        } catch {
          return val.split(',').map((s) => s.trim()).filter(Boolean);
        }
      }
      return val;
    };

    // FEAT-09 (v0.7): validate + normalise the inventory fields when
    // supplied (findByIdAndUpdate does not run schema validators here,
    // so negatives / malformed priceBreaks are rejected explicitly).
    const inventoryError = validateInventoryFields(req.body);
    if (inventoryError) {
      return res.status(400).json({ success: false, message: inventoryError });
    }

    const updates = { ...req.body };
    if ('leadTimeDays' in updates) {
      updates.leadTimeDays = isBlank(updates.leadTimeDays) ? null : Number(updates.leadTimeDays);
    }
    if ('stockQuantity' in updates) {
      updates.stockQuantity = isBlank(updates.stockQuantity) ? null : Number(updates.stockQuantity);
    }
    if (typeof updates.availabilityNote === 'string') {
      updates.availabilityNote = updates.availabilityNote.trim();
    }
    if ('priceBreaks' in updates) {
      updates.priceBreaks = normalizePriceBreaks(updates.priceBreaks) ?? [];
    }
    if (updates.allowedSizes) updates.allowedSizes = parseField(updates.allowedSizes);
    if (updates.allowedFinishes) updates.allowedFinishes = parseField(updates.allowedFinishes);
    if (updates.allowedColors) updates.allowedColors = parseField(updates.allowedColors);
    if (updates.allowedBrands) updates.allowedBrands = parseField(updates.allowedBrands);
    if (updates.specifications) updates.specifications = parseField(updates.specifications);

    if (req.files && req.files.length > 0) {
      const uploadedUrls = req.files.map(uploadedFileUrl);
      let existingImages = updates.images ? (Array.isArray(updates.images) ? updates.images : [updates.images]) : [];
      updates.images = [...existingImages, ...uploadedUrls];
    }

    const beforeProduct = await Product.findById(req.params.id).lean();
    const product = await Product.findByIdAndUpdate(req.params.id, updates, { new: true });
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    // SEC-10: audit the update
    await logAudit(req, {
      action: 'product.update',
      entityType: 'Product',
      entityId: product._id,
      before: productSnapshot(beforeProduct),
      after: productSnapshot(product),
    });

    return res.status(200).json({
      success: true,
      message: 'Product updated successfully',
      data: product,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Delete product (Admin)
// @route DELETE /api/products/:id
export const deleteProduct = async (req, res) => {
  try {
    const product = await Product.findByIdAndDelete(req.params.id);
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    // SEC-10: audit the deletion
    await logAudit(req, {
      action: 'product.delete',
      entityType: 'Product',
      entityId: product._id,
      before: productSnapshot(product),
      after: null,
    });

    return res.status(200).json({ success: true, message: 'Product deleted successfully' });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Upload image standalone
// @route POST /api/products/upload-image
export const uploadImage = (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, message: 'No image uploaded.' });
  }
  const fileUrl = uploadedFileUrl(req.file);
  return res.status(200).json({
    success: true,
    url: fileUrl,
  });
};
