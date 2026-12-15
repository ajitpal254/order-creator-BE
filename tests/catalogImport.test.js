/**
 * catalogImport.test.js
 * Live-catalog import: dry run writes nothing; apply inserts new products
 * inactive at price 0, deactivates (never deletes) old ones, and a re-run
 * keeps any price already entered. applyPrices activates priced SKUs.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Product } from '../src/models/Product.js';
import { mapItem, applyCatalog, applyPrices } from '../src/seed/catalogImport.js';

let mongod;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
}, 60000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
}, 30000);
beforeEach(() => Product.deleteMany({}));

const items = [
  {
    pid: '8',
    code: 'GENSTAR-107',
    name: 'GENSTAR-107 (Recessed Panel)',
    category: 'Spanners',
    subCategory: 'Combination Spanners',
    description: 'Drop forged spanner.',
    imageUrl: 'https://haoverseas.com/img-products/107.jpg',
    specTables: [{ headers: ['MM', 'SAE', 'QNTY/CTN/PCS'], rows: [['6', '1/4', '1000'], ['7', '', '1000']] }],
  },
  { pid: '9', code: 'GENSTAR-107', name: 'Duplicate code', category: 'Spanners', description: '', imageUrl: null, specTables: [] },
  { pid: '10', code: null, name: 'T-Bar Clamp', category: 'Vices', description: '', imageUrl: null, specTables: [] },
];

describe('mapItem', () => {
  it('derives sku, sizes, carton qty; disambiguates duplicate and missing codes', () => {
    const used = new Set();
    const [a, b, c] = items.map((i) => mapItem(i, used));
    expect(a.sku).toBe('GENSTAR-107');
    expect(a.set.allowedSizes).toEqual(['6', '7']);
    expect(a.set.pcsPerCarton).toBe(1000);
    expect(b.sku).toBe('GENSTAR-107-9');
    expect(c.sku).toBe('HAO-10');
    expect(c.set.description).toContain('Vices');
  });
});

describe('applyCatalog', () => {
  it('dry run writes nothing but reports the plan', async () => {
    await Product.create({ name: 'Old', sku: 'HAO-TOO-101', category: 'Tools', basePrice: 5 });
    const r = await applyCatalog(items, { apply: false });
    expect(r).toMatchObject({ total: 3, inserts: 3, deactivateOld: 1, applied: false });
    expect(await Product.countDocuments({})).toBe(1);
  });

  it('apply inserts inactive at 0, deactivates old, and re-run keeps entered prices', async () => {
    await Product.create({ name: 'Old', sku: 'HAO-TOO-101', category: 'Tools', basePrice: 5 });
    await applyCatalog(items, { apply: true });
    const fresh = await Product.findOne({ sku: 'GENSTAR-107' });
    expect(fresh).toMatchObject({ basePrice: 0, isActive: false, name: 'GENSTAR-107 (Recessed Panel)' });
    expect((await Product.findOne({ sku: 'HAO-TOO-101' })).isActive).toBe(false);
    expect(await Product.countDocuments({})).toBe(4);

    await Product.updateOne({ sku: 'GENSTAR-107' }, { basePrice: 2.5, isActive: true });
    await applyCatalog(items, { apply: true });
    expect(await Product.findOne({ sku: 'GENSTAR-107' })).toMatchObject({ basePrice: 2.5, isActive: true });
    expect(await Product.countDocuments({})).toBe(4);
  });
});

describe('applyPrices', () => {
  it('activates priced SKUs; reports unknown SKUs and bad prices', async () => {
    await applyCatalog(items, { apply: true });
    const csv = 'sku,basePrice,moq\nGENSTAR-107,3.2,100\nNOPE-1,4,10\nHAO-10,abc,10\n';
    const dry = await applyPrices(csv, { apply: false });
    expect(dry).toMatchObject({ updated: 1, unknownSkus: ['NOPE-1'], applied: false });
    expect((await Product.findOne({ sku: 'GENSTAR-107' })).isActive).toBe(false);

    const r = await applyPrices(csv, { apply: true });
    expect(r.invalid).toHaveLength(1);
    expect(await Product.findOne({ sku: 'GENSTAR-107' })).toMatchObject({ basePrice: 3.2, moq: 100, isActive: true });
    expect((await Product.findOne({ sku: 'HAO-10' })).isActive).toBe(false);
  });
});
