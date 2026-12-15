/**
 * Copy product images hosted on haoverseas.com into our own storage so the
 * shop keeps working if the old site goes away.
 *
 *   node src/seed/mirrorImages.js           (dry run: lists what would be copied)
 *   node src/seed/mirrorImages.js --apply
 *
 * Uses the app's storage driver. On Render the local disk is wiped on every
 * deploy, so unless STORAGE_DRIVER=s3 is configured this refuses to write
 * (override with --allow-local, e.g. for a persistent disk).
 * Re-running is safe: already-mirrored images no longer match the old host.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { Product } from '../models/Product.js';

dotenv.config();
const { storage } = await import('../services/storage.js');

const OLD_HOST = 'https://haoverseas.com/';
const TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp' };

/** img-products/a b(1).jpg -> haoverseas/a-b-1-.jpg (stable, URL-safe key). */
export const imageKey = (url) => {
  const rel = decodeURIComponent(new URL(url).pathname).replace(/^\/+/, '').replace(/^img-products\//, '');
  return `haoverseas/${rel.replace(/[^A-Za-z0-9._/-]+/g, '-')}`;
};

export const mirrorImages = async ({ apply = false, fetchImpl = fetch, store = storage } = {}) => {
  const products = await Product.find({ images: { $regex: `^${OLD_HOST}` } });
  const result = { products: products.length, copied: 0, failed: [] };
  const done = new Map(); // old url -> new url, so shared images download once
  for (const p of products) {
    const next = [];
    for (const url of p.images) {
      if (!url.startsWith(OLD_HOST)) { next.push(url); continue; }
      if (!done.has(url)) {
        const ext = path.extname(new URL(url).pathname).toLowerCase();
        try {
          if (!TYPES[ext]) throw new Error(`unsupported type ${ext}`);
          if (apply) {
            const res = await fetchImpl(url);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            done.set(url, (await store.put(imageKey(url), Buffer.from(await res.arrayBuffer()), TYPES[ext])).url);
          } else done.set(url, url);
          result.copied += 1;
        } catch (err) {
          result.failed.push(`${url}: ${err.message}`);
          done.set(url, url); // keep the old URL on failure
        }
      }
      next.push(done.get(url));
    }
    if (apply) await Product.updateOne({ _id: p._id }, { $set: { images: next } });
  }
  return { ...result, applied: apply };
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const apply = process.argv.includes('--apply');
  if (apply && storage.name === 'local' && !process.argv.includes('--allow-local')) {
    console.error('Storage driver is local: files would vanish on the next Render deploy. Set STORAGE_DRIVER=s3 (S3_BUCKET, S3_REGION, ...) or pass --allow-local.');
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGODB_URI);
  console.log(`Connected to ${mongoose.connection.host}/${mongoose.connection.name} — ${apply ? 'APPLY' : 'DRY RUN'} (storage: ${storage.name})`);
  try {
    console.log(await mirrorImages({ apply }));
  } finally {
    await mongoose.disconnect();
  }
}
