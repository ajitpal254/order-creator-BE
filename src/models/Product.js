import mongoose from 'mongoose';

const productSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Product name is required'],
      trim: true,
    },
    sku: {
      type: String,
      required: [true, 'SKU / Item code is required'],
      unique: true,
      trim: true,
      uppercase: true,
    },
    category: {
      type: String,
      required: [true, 'Category is required'],
      trim: true,
    },
    description: {
      type: String,
      default: '',
    },
    images: {
      type: [String],
      default: [],
    },
    basePrice: {
      type: Number,
      default: 0,
    },
    currency: {
      type: String,
      default: 'USD',
    },
    moq: {
      type: Number,
      default: 50,
      min: 1,
    },
    // FEAT-09 (v0.7): inventory / lead-time data. Surfaced only in this
    // release — priceBreaks are DATA ONLY and are never wired into
    // order pricing or totals; leadTimeDays feeds the serialization-time
    // estimatedShipDate on the order-detail response.
    leadTimeDays: {
      type: Number,
      default: null,
      min: 0,
    },
    stockQuantity: {
      type: Number,
      default: null,
      min: 0,
    },
    availabilityNote: {
      type: String,
      default: '',
      trim: true,
    },
    priceBreaks: {
      type: [
        {
          minQty: { type: Number, min: 1 },
          unitPrice: { type: Number, min: 0 },
        },
      ],
      default: [],
    },
    weightKg: {
      type: Number,
      default: 1.0,
    },
    pcsPerCarton: {
      type: Number,
      default: 20,
    },
    allowedSizes: {
      type: [String],
      default: [],
    },
    allowedFinishes: {
      type: [String],
      default: [],
    },
    allowedColors: {
      type: [String],
      default: [],
    },
    allowedBrands: {
      type: [String],
      default: [],
    },
    specifications: [
      {
        key: { type: String, trim: true },
        value: { type: String, trim: true },
      },
    ],
    // Second level of the category tree (e.g. Spanners > Combination Spanners).
    subCategory: {
      type: String,
      default: '',
      trim: true,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { timestamps: true }
);

// QOL-07 indexes, matched to getProducts in productController.js:
// list filter is { isActive: true, sku: { $exists } } with optional
// category equality and a name/sku/description/category search, sorted
// by createdAt desc and paginated. sku already carries a unique index.
productSchema.index({ name: 1 });
productSchema.index({ category: 1 });
productSchema.index({ isActive: 1, category: 1, subCategory: 1 });
productSchema.index({ isActive: 1, createdAt: -1 });
productSchema.index({ isActive: 1, category: 1, createdAt: -1 });

export const Product = mongoose.model('Product', productSchema);

// Quote-only: an active product with no price yet is listed in the catalog,
// but cannot be ordered (server-side pricing would make it a $0 order).
export const isQuoteOnly = (p) => !(Number(p?.basePrice) > 0);
export const isOrderable = (p) => Boolean(p?.isActive) && !isQuoteOnly(p);
