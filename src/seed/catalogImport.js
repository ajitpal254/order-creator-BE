/**
 * Apply a crawled live catalog (see crawlLiveCatalog.js) to the products
 * collection, and bulk-price products from a CSV.
 *
 * Safety rules:
 *  - Every function takes `apply`; with apply=false nothing is written.
 *  - Re-running is safe: existing SKUs only get their descriptive fields
 *    refreshed. basePrice, moq and isActive are set on INSERT only, so
 *    prices you have entered are never overwritten.
 *  - New products start inactive at price 0 (price 0). activate=true lists them
 *    as quote-only (no price shown, cannot be ordered: see isOrderable).
 *    Pricing a SKU via applyPrices also activates it.
 *  - Old products are deactivated, never deleted.
 */
import { Product } from '../models/Product.js';

const num = (s) => {
  const n = Number(String(s).replace(/[^\d.]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
};

// The old site was built from spreadsheets: Excel turned fractions like 1/4 into
// dates ("4-Jan"). Month = numerator, day = denominator.
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
export const fixDateFraction = (v) => {
  const m = /^(\d{1,2})-([A-Za-z]{3})$/.exec(String(v).trim());
  const mi = m ? MONTHS.indexOf(m[2].toLowerCase()) : -1;
  return mi >= 0 ? `${mi + 1}/${m[1]}` : v;
};

// "GENSTAR-232 -Socket" / "GENSTAR125- Panel" -> "GENSTAR-232 - Socket" (SKU is left alone).
export const cleanName = (name) =>
  name.replace(/^([A-Za-z]+-?\d+[A-Za-z]*)\s*-\s*(\S)/, '$1 - $2').replace(/\s+/g, ' ').trim();

export const mapItem = (item, usedSkus) => {
  let sku = (item.code || `HAO-${item.pid}`).toUpperCase();
  if (usedSkus.has(sku)) sku = `${sku}-${item.pid}`;
  usedSkus.add(sku);

  const tables = (item.specTables || [])
    .filter((t) => t.rows?.length)
    .map((t) => ({ ...t, rows: t.rows.map((r) => r.map(fixDateFraction)) }));
  const specs = [
    { key: 'Product code', value: item.code || sku },
    ...(item.subCategory ? [{ key: 'Sub-category', value: item.subCategory }] : []),
  ];
  const sizes = new Set();
  let pcsPerCarton = null;
  for (const t of tables) {
    const qtyCol = t.headers.findIndex((h) => /qn?ty|ctn|carton/i.test(h));
    for (const row of t.rows.slice(0, 60)) {
      if (row[0]) sizes.add(row[0]);
      if (!pcsPerCarton && qtyCol >= 0) pcsPerCarton = num(row[qtyCol]);
      if (specs.length < 40 && row[0]) {
        const rest = row.slice(1).map((v, i) => (v ? `${t.headers[i + 1] || ''} ${v}`.trim() : '')).filter(Boolean);
        specs.push({ key: `${t.headers[0] || 'Size'} ${row[0]}`.trim(), value: rest.join('; ') || '-' });
      }
    }
  }

  return {
    sku,
    set: {
      name: cleanName(item.name),
      subCategory: item.subCategory || '',
      category: item.category,
      description: item.description || `${item.name} — ${item.category} by H.A. Overseas.`,
      images: item.imageUrl ? [item.imageUrl] : [],
      allowedSizes: [...sizes].slice(0, 60),
      specifications: specs,
      ...(pcsPerCarton ? { pcsPerCarton } : {}),
    },
  };
};

export const applyCatalog = async (items, { apply = false, activate = false } = {}) => {
  const used = new Set();
  const mapped = items.map((i) => mapItem(i, used));
  const existing = new Set((await Product.find({ sku: { $in: mapped.map((m) => m.sku) } }, 'sku')).map((p) => p.sku));
  const toDeactivate = await Product.countDocuments({ sku: { $nin: mapped.map((m) => m.sku) }, isActive: true });
  const summary = { total: mapped.length, inserts: mapped.filter((m) => !existing.has(m.sku)).length, updates: existing.size, deactivateOld: toDeactivate };
  if (!apply) return { ...summary, applied: false };

  for (const m of mapped) {
    await Product.updateOne(
      { sku: m.sku },
      { $set: m.set, $setOnInsert: { sku: m.sku, basePrice: 0, currency: 'USD', moq: 50, isActive: false } },
      { upsert: true }
    );
  }
  await Product.updateMany({ sku: { $nin: mapped.map((m) => m.sku) }, isActive: true }, { $set: { isActive: false } });
  // List unpriced products as quote-only. Overrides a manual deactivation of these SKUs.
  if (activate) await Product.updateMany({ sku: { $in: mapped.map((m) => m.sku) } }, { $set: { isActive: true } });
  return { ...summary, applied: true };
};

/** CSV: header row `sku,basePrice[,moq]`. Priced rows are activated. */
export const applyPrices = async (csv, { apply = false } = {}) => {
  const lines = csv.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const [header, ...rows] = lines;
  const cols = header.split(',').map((c) => c.trim().toLowerCase());
  const iSku = cols.indexOf('sku');
  const iPrice = cols.indexOf('baseprice');
  const iMoq = cols.indexOf('moq');
  if (iSku < 0 || iPrice < 0) throw new Error('CSV needs sku and basePrice columns');

  const result = { updated: 0, unknownSkus: [], invalid: [] };
  for (const [n, line] of rows.entries()) {
    const c = line.split(',').map((x) => x.trim());
    const price = Number(c[iPrice]);
    if (!(price > 0)) { result.invalid.push(`row ${n + 2}: bad price "${c[iPrice]}"`); continue; }
    const patch = { basePrice: price, isActive: true, ...(iMoq >= 0 && Number(c[iMoq]) > 0 ? { moq: Number(c[iMoq]) } : {}) };
    const sku = c[iSku].toUpperCase();
    if (!(await Product.exists({ sku }))) { result.unknownSkus.push(sku); continue; }
    if (apply) await Product.updateOne({ sku }, { $set: patch });
    result.updated += 1;
  }
  return { ...result, applied: apply };
};
