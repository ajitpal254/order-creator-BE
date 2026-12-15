/**
 * node src/seed/applyLiveCatalog.js [--file data/live-catalog.json] [--activate] [--apply]
 * node src/seed/applyLiveCatalog.js --prices prices.csv [--apply]
 *
 * Dry run unless --apply. Needs MONGODB_URI (env or .env). Before any write it
 * exports the current products to backups/products-<timestamp>.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { Product } from '../models/Product.js';
import { applyCatalog, applyPrices } from './catalogImport.js';

dotenv.config();
const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const apply = args.includes('--apply');
const activate = args.includes('--activate'); // list unpriced products as quote-only
const pricesFile = opt('--prices');
const file = opt('--file') || 'data/live-catalog.json';

if (!process.env.MONGODB_URI) {
  console.error('MONGODB_URI is not set.');
  process.exit(1);
}
await mongoose.connect(process.env.MONGODB_URI);
console.log(`Connected to ${mongoose.connection.host}/${mongoose.connection.name} — ${apply ? 'APPLY' : 'DRY RUN'}`);

try {
  if (apply) {
    const dir = 'backups';
    fs.mkdirSync(dir, { recursive: true });
    const backup = path.join(dir, `products-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(backup, JSON.stringify(await Product.find({}).lean(), null, 2));
    console.log(`Backup written: ${backup}`);
  }
  const result = pricesFile
    ? await applyPrices(fs.readFileSync(pricesFile, 'utf8'), { apply })
    : await applyCatalog(JSON.parse(fs.readFileSync(file, 'utf8')).items, { apply, activate });
  console.log(result);
  if (!apply) console.log('Nothing written. Re-run with --apply to commit.');
} finally {
  await mongoose.disconnect();
}
