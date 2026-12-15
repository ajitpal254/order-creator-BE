/**
 * statsOverview.test.js
 * GET /api/orders/stats/overview reports overdue invoices and pending approvals.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import express from 'express';

import { sanitizeMongoInput } from '../src/middleware/mongoSanitize.js';
import { jsonBodyParser } from '../src/middleware/bodyParsers.js';
import { globalErrorHandler } from '../src/middleware/errorHandler.js';
import orderRoutes from '../src/routes/orderRoutes.js';
import { User } from '../src/models/User.js';
import { generateAccessToken } from '../src/utils/token.js';

let mongod, app, adminToken;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  app = express();
  app.use(jsonBodyParser);
  app.use(sanitizeMongoInput);
  app.use('/api/orders', orderRoutes);
  app.use(globalErrorHandler);
  const user = await User.create({
    customerName: 'Bulk Buyer',
    businessName: 'Bulk Corp',
    country: 'Canada',
    phoneNumber: '+1-555-0100',
    address: '1 Test St',
    username: 'bulk_buyer',
    email: 'bulk@example.com',
    password: 'longpassword1',
    role: 'user',
  });
  const admin = await User.create({ ...user.toObject(), _id: undefined, username: 'bulk_admin', email: 'bulkadmin@example.com', role: 'admin', password: 'longpassword1' });
  adminToken = generateAccessToken(admin);
}, 60000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
}, 30000);

describe('GET /api/orders/stats/overview', () => {
  it('reports pending approvals and overdue invoices', async () => {
    await mongoose.connection.collection('invoices').insertMany([
      { invoiceNumber: 'S-1', status: 'overdue', balanceDue: 40 },
      { invoiceNumber: 'S-2', status: 'overdue', balanceDue: 2.5 },
      { invoiceNumber: 'S-3', status: 'paid', balanceDue: 0 },
    ]);
    const res = await request(app).get('/api/orders/stats/overview').set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.stats.overdueInvoices).toEqual({ count: 2, total: 42.5 });
    expect(res.body.stats.pendingApprovals).toBe(0);
    expect(res.body.stats.revenueByCurrency).toEqual({});
  });
});