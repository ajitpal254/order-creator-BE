/**
 * reviewFixes.test.js — external-review fixes (non-invoice scope)
 *
 * C1: server-side pricing — buyer order lines must reference an
 *     existing, active catalog product; the price always comes from
 *     the catalog; MOQ enforced. Staff keep custom-priced lines.
 *     The template → draft-order path reprices the same way.
 * C4: the seed catalog sync is bootstrap-only (empty collection or
 *     SEED_CATALOG=true) — admin product edits survive a reboot.
 * H1: /uploads no longer serves documents/proofs publicly; only
 *     product images (prod_*) stay public. Proofs are downloadable
 *     via the authenticated GET /api/payments/:id/proof route.
 * H5: payment requests are capped at the order's outstanding balance;
 *     a confirmed payment can never be rejected/flipped to failed.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import express from 'express';
import cookieParser from 'cookie-parser';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { sanitizeMongoInput } from '../src/middleware/mongoSanitize.js';
import { jsonBodyParser, urlencodedBodyParser } from '../src/middleware/bodyParsers.js';
import { globalErrorHandler } from '../src/middleware/errorHandler.js';
import { createPublicUploadsHandler } from '../src/middleware/publicUploads.js';
import orderRoutes from '../src/routes/orderRoutes.js';
import templateRoutes from '../src/routes/templateRoutes.js';
import paymentRoutes from '../src/routes/paymentRoutes.js';
import { User } from '../src/models/User.js';
import { Order } from '../src/models/Order.js';
import { Product } from '../src/models/Product.js';
import { Payment } from '../src/models/Payment.js';
import { OrderTemplate } from '../src/models/OrderTemplate.js';
import { Counter } from '../src/models/Counter.js';
import { Category, Finish, Color, Brand, Size } from '../src/models/Attributes.js';
import { generateAccessToken } from '../src/utils/token.js';
import { seedDatabase } from '../src/seed/seedData.js';

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64'
);

let uploadsFixtureDir;

function buildTestApp() {
  const app = express();
  app.use(jsonBodyParser);
  app.use(urlencodedBodyParser);
  app.use(cookieParser());
  app.use(sanitizeMongoInput);
  // Mirror server.js: the restricted uploads handler + a JSON 404.
  app.use('/uploads', createPublicUploadsHandler(uploadsFixtureDir));
  app.use('/api/orders', orderRoutes);
  app.use('/api/templates', templateRoutes);
  app.use('/api/payments', paymentRoutes);
  app.use((req, res) => res.status(404).json({ success: false, message: 'not found' }));
  app.use(globalErrorHandler);
  return app;
}

const makeUser = (overrides = {}) => ({
  customerName: 'Review Buyer',
  businessName: 'Review Corp',
  country: 'Canada',
  phoneNumber: '+1-555-0100',
  address: '123 Test St',
  username: `rev_${Date.now()}_${Math.random().toString(36).slice(2)}`,
  email: `rev_${Date.now()}_${Math.random().toString(36).slice(2)}@example.com`,
  password: 'Password123!',
  role: 'user',
  ...overrides,
});

let mongod;
let app;
let buyer, buyerToken;
let other, otherToken;
let staff, staffToken;
let orderSeq = 0;

const auth = (token) => ({ Authorization: `Bearer ${token}` });

const makeCatalogProduct = (overrides = {}) =>
  Product.create({
    name: 'Review Hammer',
    sku: `REV-HMR-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    category: 'Tools',
    basePrice: 20,
    moq: 10,
    ...overrides,
  });

const makePaymentOrder = async (totalAmount = 100) => {
  orderSeq += 1;
  return Order.create({
    orderNumber: `HAO-2026-700${String(orderSeq).padStart(3, '0')}`,
    user: buyer._id,
    customerDetails: {
      customerName: buyer.customerName,
      businessName: buyer.businessName,
      email: buyer.email,
    },
    items: [{ productName: 'Hammer', sku: 'HAM-1', quantity: 1, unitPrice: totalAmount }],
    totalAmount,
    currency: 'USD',
    status: 'Confirmed',
  });
};

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());

  uploadsFixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hao-uploads-'));
  fs.mkdirSync(path.join(uploadsFixtureDir, 'order-docs', 'abc123'), { recursive: true });
  fs.writeFileSync(path.join(uploadsFixtureDir, 'order-docs', 'abc123', 'packing_list_v1.pdf'), '%PDF-fake');
  fs.writeFileSync(path.join(uploadsFixtureDir, 'pay_1700000000000_deadbeef.pdf'), '%PDF-fake');
  fs.writeFileSync(path.join(uploadsFixtureDir, 'prod_1700000000000_deadbeef.png'), PNG_BYTES);

  app = buildTestApp();

  buyer = await User.create(makeUser({ customerName: 'Buyer One' }));
  other = await User.create(makeUser({ customerName: 'Buyer Two' }));
  staff = await User.create(makeUser({ customerName: 'Staff One', role: 'admin' }));
  buyerToken = generateAccessToken(buyer);
  otherToken = generateAccessToken(other);
  staffToken = generateAccessToken(staff);
}, 120000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
  fs.rmSync(uploadsFixtureDir, { recursive: true, force: true });
}, 60000);

beforeEach(async () => {
  await Order.deleteMany({});
  await Product.deleteMany({});
  await Payment.deleteMany({});
  await OrderTemplate.deleteMany({});
  await Counter.deleteMany({});
});

// ── C1: createOrder server-side pricing ─────────────────────────────────────
describe('C1 — POST /api/orders pricing is server-side for buyers', () => {
  const postOrder = (token, items) =>
    request(app).post('/api/orders').set(auth(token)).send({ items });

  it('rejects a buyer line with no product id (400)', async () => {
    const res = await postOrder(buyerToken, [
      { productName: 'Hammer', sku: 'X-1', quantity: 1000, unitPrice: 0.01 },
    ]);
    expect(res.status).toBe(400);
    expect(await Order.countDocuments({})).toBe(0);
  });

  it('rejects a buyer line with a fake product id (400)', async () => {
    const res = await postOrder(buyerToken, [
      { product: new mongoose.Types.ObjectId(), productName: 'Hammer', quantity: 10, unitPrice: 0.01 },
    ]);
    expect(res.status).toBe(400);
    expect(await Order.countDocuments({})).toBe(0);
  });

  it('rejects a buyer line with a garbage product id (400)', async () => {
    const res = await postOrder(buyerToken, [
      { product: 'not-an-id', productName: 'Hammer', quantity: 10, unitPrice: 0.01 },
    ]);
    expect(res.status).toBe(400);
    expect(await Order.countDocuments({})).toBe(0);
  });

  it('ignores a tampered unitPrice: totals use the catalog price', async () => {
    const prod = await makeCatalogProduct(); // basePrice 20, moq 10
    const res = await postOrder(buyerToken, [
      { product: prod._id, productName: prod.name, sku: prod.sku, quantity: 10, unitPrice: 0.01 },
    ]);
    expect(res.status).toBe(201);
    expect(res.body.order.items[0].unitPrice).toBe(20);
    expect(res.body.order.items[0].totalPrice).toBe(200);
    expect(res.body.order.totalAmount).toBe(200);
    expect(res.body.order.subtotalAmount).toBe(200);
  });

  it('rejects a buyer line below the product MOQ (400)', async () => {
    const prod = await makeCatalogProduct(); // moq 10
    const res = await postOrder(buyerToken, [
      { product: prod._id, productName: prod.name, sku: prod.sku, quantity: 5, unitPrice: 20 },
    ]);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Minimum order quantity/);
  });

  it('rejects a buyer line for an inactive product (400)', async () => {
    const prod = await makeCatalogProduct({ isActive: false });
    const res = await postOrder(buyerToken, [
      { product: prod._id, productName: prod.name, sku: prod.sku, quantity: 10, unitPrice: 20 },
    ]);
    expect(res.status).toBe(400);
  });

  it('staff can still create a custom-priced line without a product', async () => {
    const res = await postOrder(staffToken, [
      { productName: 'Custom Fabrication', sku: 'CUST-1', quantity: 4, unitPrice: 3.5 },
    ]);
    expect(res.status).toBe(201);
    expect(res.body.order.items[0].product).toBeNull();
    expect(res.body.order.items[0].unitPrice).toBe(3.5);
    expect(res.body.order.totalAmount).toBe(14);
  });
});

// ── C1: template path repricing ─────────────────────────────────────────────
describe('C1 — POST /api/templates/:id/create-order reprices for buyers', () => {
  it('reprices template lines from the catalog, ignoring stored prices', async () => {
    const prod = await makeCatalogProduct(); // basePrice 20, moq 10
    const created = await request(app)
      .post('/api/templates')
      .set(auth(buyerToken))
      .send({
        name: 'Smuggled Prices',
        items: [
          { product: prod._id, productName: prod.name, sku: prod.sku, quantity: 10, unitPrice: 0.01, totalPrice: 0.1 },
        ],
      });
    expect(created.status).toBe(201);

    const res = await request(app)
      .post(`/api/templates/${created.body.data._id}/create-order`)
      .set(auth(buyerToken));
    expect(res.status).toBe(201);
    expect(res.body.data.items[0].unitPrice).toBe(20);
    expect(res.body.data.items[0].totalPrice).toBe(200);
    expect(res.body.data.totalAmount).toBe(200);
  });

  it('rejects a buyer template whose lines have no catalog product (400)', async () => {
    const created = await request(app)
      .post('/api/templates')
      .set(auth(buyerToken))
      .send({
        name: 'Productless',
        items: [{ productName: 'Ghost', sku: 'GHO-1', quantity: 10, unitPrice: 0.01, totalPrice: 0.1 }],
      });
    expect(created.status).toBe(201);

    const res = await request(app)
      .post(`/api/templates/${created.body.data._id}/create-order`)
      .set(auth(buyerToken));
    expect(res.status).toBe(400);
    expect(await Order.countDocuments({})).toBe(0);
  });
});

// ── C4: seed catalog gate ───────────────────────────────────────────────────
describe('C4 — seedDatabase catalog sync is bootstrap-only', () => {
  beforeEach(async () => {
    delete process.env.SEED_CATALOG;
    delete process.env.ADMIN_PASSWORD;
    await Product.deleteMany({});
    await Category.deleteMany({});
    await Finish.deleteMany({});
    await Color.deleteMany({});
    await Brand.deleteMany({});
    await Size.deleteMany({});
  });

  it('seeds the catalog into an empty collection', async () => {
    await seedDatabase();
    expect(await Product.countDocuments({})).toBeGreaterThan(0);
  });

  it('preserves an admin price edit on the next seed run', async () => {
    await seedDatabase();
    const prod = await Product.findOne({ sku: 'HAO-HMR-117' });
    expect(prod).not.toBeNull();
    prod.basePrice = 6.25;
    await prod.save();

    await seedDatabase();
    const after = await Product.findOne({ sku: 'HAO-HMR-117' });
    expect(after.basePrice).toBe(6.25);
  });

  it('does not resurrect a deleted catalog product on the next seed run', async () => {
    await seedDatabase();
    await Product.deleteOne({ sku: 'HAO-HMR-117' });
    await seedDatabase();
    expect(await Product.findOne({ sku: 'HAO-HMR-117' })).toBeNull();
  });

  it('SEED_CATALOG=true forces a resync that restores catalog values', async () => {
    await seedDatabase();
    const prod = await Product.findOne({ sku: 'HAO-HMR-117' });
    prod.basePrice = 6.25;
    await prod.save();

    process.env.SEED_CATALOG = 'true';
    await seedDatabase();
    const after = await Product.findOne({ sku: 'HAO-HMR-117' });
    expect(after.basePrice).toBe(4.8);
  });
});

// ── H1: uploads are not public (except product images) ─────────────────────
describe('H1 — /uploads serves only product images publicly', () => {
  it('blocks a generated order document path without login (404)', async () => {
    const res = await request(app).get('/uploads/order-docs/abc123/packing_list_v1.pdf');
    expect(res.status).toBe(404);
  });

  it('blocks a payment proof file without login (404)', async () => {
    const res = await request(app).get('/uploads/pay_1700000000000_deadbeef.pdf');
    expect(res.status).toBe(404);
  });

  it('still serves a product image publicly (200)', async () => {
    const res = await request(app).get('/uploads/prod_1700000000000_deadbeef.png');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/image\/png/);
  });
});

// ── H1: authenticated proof download ────────────────────────────────────────
describe('H1 — GET /api/payments/:id/proof is authenticated + scoped', () => {
  const createdProofFiles = [];

  afterAll(async () => {
    // Proof uploads land in the app storage dir (cwd/uploads) — remove
    // the files this suite created.
    const dir = process.env.UPLOADS_DIR || path.resolve(process.cwd(), 'uploads');
    for (const name of createdProofFiles) {
      await fs.promises.unlink(path.join(dir, name)).catch(() => {});
    }
  });

  const setupPaymentWithProof = async () => {
    const order = await makePaymentOrder(100);
    const created = await request(app)
      .post('/api/payments/request')
      .set(auth(buyerToken))
      .send({ orderId: order._id, amount: 40, method: 'bank_transfer' });
    expect(created.status).toBe(201);
    const payId = created.body.data.payment._id;
    const upload = await request(app)
      .post(`/api/payments/${payId}/proof`)
      .set(auth(buyerToken))
      .attach('proof', PNG_BYTES, 'proof.png');
    expect(upload.status).toBe(200);
    const payment = await Payment.findById(payId);
    if (payment.proofFile) createdProofFiles.push(payment.proofFile);
    return payId;
  };

  it('requires authentication (401)', async () => {
    const payId = await setupPaymentWithProof();
    const res = await request(app).get(`/api/payments/${payId}/proof`);
    expect(res.status).toBe(401);
  });

  it('hides the proof from another buyer (404)', async () => {
    const payId = await setupPaymentWithProof();
    const res = await request(app).get(`/api/payments/${payId}/proof`).set(auth(otherToken));
    expect(res.status).toBe(404);
  });

  it('lets the owning buyer download their proof (200)', async () => {
    const payId = await setupPaymentWithProof();
    const res = await request(app).get(`/api/payments/${payId}/proof`).set(auth(buyerToken));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/image\/png/);
  });

  it('lets staff download the proof (200)', async () => {
    const payId = await setupPaymentWithProof();
    const res = await request(app).get(`/api/payments/${payId}/proof`).set(auth(staffToken));
    expect(res.status).toBe(200);
  });
});

// ── H5: payment balance cap + status guard ──────────────────────────────────
describe('H5 — payment request cap and reject guard', () => {
  const requestPayment = (orderId, amount) =>
    request(app)
      .post('/api/payments/request')
      .set(auth(buyerToken))
      .send({ orderId, amount, method: 'bank_transfer' });

  it('rejects a request above the order total (400)', async () => {
    const order = await makePaymentOrder(100);
    const res = await requestPayment(order._id, 150);
    expect(res.status).toBe(400);
    expect(await Payment.countDocuments({})).toBe(0);
  });

  it('rejects a request above the outstanding balance after a confirmed payment', async () => {
    const order = await makePaymentOrder(100);
    const first = await requestPayment(order._id, 40);
    expect(first.status).toBe(201);
    const confirm = await request(app)
      .post(`/api/payments/${first.body.data.payment._id}/confirm`)
      .set(auth(staffToken))
      .send({});
    expect(confirm.status).toBe(200);

    const tooMuch = await requestPayment(order._id, 61);
    expect(tooMuch.status).toBe(400);

    const exact = await requestPayment(order._id, 60);
    expect(exact.status).toBe(201);
  });

  it('a confirmed payment can never be rejected (400, stays confirmed)', async () => {
    const order = await makePaymentOrder(100);
    const created = await requestPayment(order._id, 25);
    const payId = created.body.data.payment._id;
    const confirm = await request(app)
      .post(`/api/payments/${payId}/confirm`)
      .set(auth(staffToken))
      .send({});
    expect(confirm.status).toBe(200);

    const res = await request(app)
      .post(`/api/payments/${payId}/reject`)
      .set(auth(staffToken))
      .send({ reason: 'Changed our mind' });
    expect(res.status).toBe(400);
    expect((await Payment.findById(payId)).status).toBe('confirmed');
  });

  it('a pending payment can still be rejected, but not twice', async () => {
    const order = await makePaymentOrder(100);
    const created = await requestPayment(order._id, 25);
    const payId = created.body.data.payment._id;

    const res = await request(app)
      .post(`/api/payments/${payId}/reject`)
      .set(auth(staffToken))
      .send({ reason: 'Blurry proof' });
    expect(res.status).toBe(200);
    expect(res.body.data.payment.status).toBe('failed');

    const again = await request(app)
      .post(`/api/payments/${payId}/reject`)
      .set(auth(staffToken))
      .send({ reason: 'Again' });
    expect(again.status).toBe(400);
  });
});
