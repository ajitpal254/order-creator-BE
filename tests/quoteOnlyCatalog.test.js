/**
 * quoteOnlyCatalog.test.js
 * - Active products with no price are listed but cannot be ordered
 *   (buyer order -> 400 "Request a quote"); priced products still order.
 * - GET /api/products/categories returns the category > sub-category tree
 *   built from active products; /api/products?subCategory= filters.
 * - RFQ items keep an optional sku.
 * - Import helpers: date-mangled fractions and name spacing are fixed,
 *   subCategory is stored, activate=true lists unpriced products.
 * - mirrorImages copies old-host images to storage and rewrites URLs.
 */
import request from 'supertest';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import express from 'express';
import cookieParser from 'cookie-parser';
import { sanitizeMongoInput } from '../src/middleware/mongoSanitize.js';
import { jsonBodyParser } from '../src/middleware/bodyParsers.js';
import { globalErrorHandler } from '../src/middleware/errorHandler.js';
import orderRoutes from '../src/routes/orderRoutes.js';
import productRoutes from '../src/routes/productRoutes.js';
import publicRoutes from '../src/routes/publicRoutes.js';
import { User } from '../src/models/User.js';
import { Product, isOrderable } from '../src/models/Product.js';
import { RfqSubmission } from '../src/models/RfqSubmission.js';
import { FxRate } from '../src/models/FxRate.js';
import { generateAccessToken } from '../src/utils/token.js';
import { applyCatalog, fixDateFraction, cleanName } from '../src/seed/catalogImport.js';
import { mirrorImages, imageKey } from '../src/seed/mirrorImages.js';

let mongod, app, token;
const auth = () => ({ Authorization: `Bearer ${token}` });

beforeAll(async () => {
  process.env.RFQ_RATE_LIMIT_MAX = '100';
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  app = express();
  app.use(jsonBodyParser);
  app.use(cookieParser());
  app.use(sanitizeMongoInput);
  app.use('/api/orders', orderRoutes);
  app.use('/api/products', productRoutes);
  app.use('/api/public', publicRoutes);
  app.use(globalErrorHandler);
  const u = await User.create({
    customerName: 'Quote Buyer', businessName: 'Q Corp', country: 'Canada', phoneNumber: '+1-555-0100',
    address: '1 Test St', username: `q_${Date.now()}`, email: `q_${Date.now()}@example.com`,
    password: 'testpassword123', role: 'user',
  });
  token = generateAccessToken(u);
  await FxRate.deleteMany({});
}, 60000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
}, 30000);
beforeEach(async () => {
  await Product.deleteMany({});
  await RfqSubmission.deleteMany({});
});

const seed = () =>
  Product.create([
    { name: 'Priced', sku: 'P-1', category: 'Spanners', subCategory: 'Combination Spanners', basePrice: 2, moq: 1, isActive: true },
    { name: 'Unpriced', sku: 'Q-1', category: 'Spanners', subCategory: 'Ring Spanners', basePrice: 0, moq: 1, isActive: true },
    { name: 'Other', sku: 'Q-2', category: 'Sockets', basePrice: 0, isActive: true },
    { name: 'Hidden', sku: 'Q-3', category: 'Vices', basePrice: 0, isActive: false },
  ]);

describe('quote-only products', () => {
  it('isOrderable needs active AND priced', () => {
    expect(isOrderable({ isActive: true, basePrice: 1 })).toBe(true);
    expect(isOrderable({ isActive: true, basePrice: 0 })).toBe(false);
    expect(isOrderable({ isActive: false, basePrice: 5 })).toBe(false);
  });

  it('lists unpriced active products but rejects ordering them', async () => {
    const [priced, unpriced] = await seed();
    const list = await request(app).get('/api/products');
    expect(list.body.data.map((p) => p.sku).sort()).toEqual(['P-1', 'Q-1', 'Q-2']);

    const bad = await request(app).post('/api/orders').set(auth())
      .send({ items: [{ productName: 'Unpriced', sku: 'Q-1', product: unpriced._id, quantity: 5 }] });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toMatch(/Request a quote/);

    const ok = await request(app).post('/api/orders').set(auth())
      .send({ items: [{ productName: 'Priced', sku: 'P-1', product: priced._id, quantity: 5 }] });
    expect(ok.status).toBe(201);
  });
});

describe('category tree', () => {
  it('groups active products by category and sub-category; filters by subCategory', async () => {
    await seed();
    const res = await request(app).get('/api/products/categories');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      { name: 'Sockets', count: 1, subCategories: [] },
      {
        name: 'Spanners',
        count: 2,
        subCategories: [
          { name: 'Combination Spanners', count: 1 },
          { name: 'Ring Spanners', count: 1 },
        ],
      },
    ]);
    const sub = await request(app).get('/api/products').query({ subCategory: 'Ring Spanners' });
    expect(sub.body.data.map((p) => p.sku)).toEqual(['Q-1']);
  });
});

describe('RFQ sku', () => {
  it('keeps an optional sku on items', async () => {
    const res = await request(app).post('/api/public/rfq').send({
      name: 'A', email: 'a@example.com', company: 'C', message: 'quote please',
      items: [{ productName: 'Unpriced', quantity: 10, sku: 'Q-1' }],
    });
    expect(res.status).toBe(201);
    const saved = await RfqSubmission.findOne({});
    expect(saved.items[0].sku).toBe('Q-1');
  });
});

describe('import cleanup', () => {
  it('fixes date-mangled fractions and name spacing', () => {
    expect(fixDateFraction('4-Jan')).toBe('1/4');
    expect(fixDateFraction('3-Mar')).toBe('3/3');
    expect(fixDateFraction('1000')).toBe('1000');
    expect(fixDateFraction('Chrome')).toBe('Chrome');
    expect(cleanName('GENSTAR-232 -Socket')).toBe('GENSTAR-232 - Socket');
    expect(cleanName('GENSTAR125- Combination  spanner')).toBe('GENSTAR125 - Combination spanner');
    expect(cleanName('GENSTAR-107 (Recessed Panel)')).toBe('GENSTAR-107 (Recessed Panel)');
  });

  it('stores subCategory and activate=true lists unpriced products', async () => {
    const items = [{ pid: '1', code: 'G-1', name: 'G-1 -Thing', category: 'Spanners', subCategory: 'Ring Spanners', description: 'd', imageUrl: null, specTables: [{ headers: ['MM', 'SAE'], rows: [['6', '4-Jan']] }] }];
    await applyCatalog(items, { apply: true });
    expect(await Product.findOne({ sku: 'G-1' })).toMatchObject({ isActive: false, subCategory: 'Ring Spanners', name: 'G-1 - Thing' });
    await applyCatalog(items, { apply: true, activate: true });
    const p = await Product.findOne({ sku: 'G-1' });
    expect(p.isActive).toBe(true);
    expect(p.basePrice).toBe(0);
    expect(p.specifications.some((s) => s.value.includes('SAE 1/4'))).toBe(true);
  });
});

describe('mirrorImages', () => {
  const OLD = 'https://haoverseas.com/img-products/a b(1).jpg';
  const fakeFetch = async (url) => (url.includes('bad') ? { ok: false, status: 404 } : { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer });
  const puts = [];
  const store = { name: 'fake', put: async (key) => (puts.push(key), { url: `https://cdn.example/${key}` }) };

  it('builds URL-safe keys', () => {
    expect(imageKey(OLD)).toBe('haoverseas/a-b-1-.jpg');
  });

  it('dry run changes nothing; apply copies once per image and keeps old URL on failure', async () => {
    await Product.create([
      { name: 'A', sku: 'M-1', category: 'X', images: [OLD] },
      { name: 'B', sku: 'M-2', category: 'X', images: [OLD, 'https://haoverseas.com/img-products/bad.jpg', 'https://cdn.other/z.jpg'] },
    ]);
    const dry = await mirrorImages({ apply: false, fetchImpl: fakeFetch, store });
    expect(dry).toMatchObject({ products: 2, copied: 2, applied: false });
    expect((await Product.findOne({ sku: 'M-1' })).images[0]).toBe(OLD);

    const r = await mirrorImages({ apply: true, fetchImpl: fakeFetch, store });
    expect(r.copied).toBe(1);
    expect(r.failed).toHaveLength(1);
    expect(puts).toEqual(['haoverseas/a-b-1-.jpg']); // shared image fetched once
    const b = await Product.findOne({ sku: 'M-2' });
    expect(b.images[0]).toBe('https://cdn.example/haoverseas/a-b-1-.jpg');
    expect(b.images[1]).toBe('https://haoverseas.com/img-products/bad.jpg');
    expect(b.images[2]).toBe('https://cdn.other/z.jpg');
  });
});
