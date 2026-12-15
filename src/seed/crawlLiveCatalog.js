/**
 * Crawl the live H.A. Overseas catalog (haoverseas.com) into a local JSON file.
 * Read-only: touches no database. Review the output before applying it.
 *
 *   node src/seed/crawlLiveCatalog.js [outFile]   (default data/live-catalog.json)
 *
 * Site shape: index -> products.php?cid&sid (listing) -> product-dscrt.php?pid (detail).
 * The site publishes no prices, so none are produced here.
 */
import fs from 'node:fs';
import path from 'node:path';

const BASE = 'https://haoverseas.com/';
const DELAY_MS = 250;
const out = process.argv[2] || 'data/live-catalog.json';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = async (url) => {
  await sleep(DELAY_MS);
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (catalog-sync)' } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.text();
};
const decode = (s) =>
  s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&deg;/g, '°')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&rsquo;|&lsquo;/g, "'")
    .replace(/&frac12;/g, '1/2')
    .replace(/&[a-z]+;/g, ' ');
const text = (html) => decode(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const abs = (rel) => new URL(rel.replace(/&amp;/g, '&'), BASE).href;

// 1) every listing URL linked from the home page menu
const index = await get(BASE);
const listings = new Map();
for (const m of index.matchAll(/href="(products\.php\?[^"]+)"/g)) {
  const u = new URL(abs(m[1]));
  const key = `${u.searchParams.get('cid')}:${u.searchParams.get('sid')}`;
  if (!listings.has(key)) {
    listings.set(key, {
      url: u.href,
      category: (u.searchParams.get('cname') || '').trim(),
      subCategory: (u.searchParams.get('sname') || '').trim(),
      sid: u.searchParams.get('sid'),
    });
  }
}
console.log(`Listings: ${listings.size}`);

// 2) product ids per listing (prefer the most specific sub-category)
const products = new Map();
for (const l of listings.values()) {
  const html = await get(l.url);
  for (const m of html.matchAll(/href="(product-dscrt\.php\?[^"]*pid=(\d+)[^"]*)"/g)) {
    const pid = m[2];
    const prev = products.get(pid);
    if (!prev || (prev.sid === '0' && l.sid !== '0')) products.set(pid, { pid, ...l, detailUrl: abs(m[1]) });
  }
}
console.log(`Products found: ${products.size}`);

// 3) detail pages
const items = [];
for (const p of products.values()) {
  try {
    const html = await get(p.detailUrl);
    const body = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '');
    const name = text((body.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i) || [])[1] || '');
    // First paragraph AFTER the product title (earlier <p>s are site boilerplate).
    const afterName = body.slice(Math.max(0, body.search(/<h3[^>]*>/i)));
    const desc = text((afterName.match(/<p[^>]*>([\s\S]*?)<\/p>/i) || [])[1] || '');
    const code = (name.match(/^([A-Za-z]+-?\d+[A-Za-z]*)/) || [])[1] || null;
    const img = (body.match(/<img[^>]+src="(img-products\/[^"]+)"/i) || [])[1];
    const tables = [...body.matchAll(/<table[\s\S]*?<\/table>/gi)].map((t) => {
      const rows = [...t[0].matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((r) =>
        [...r[0].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => text(c[1]))
      );
      return { headers: rows[0] || [], rows: rows.slice(1).filter((r) => r.some(Boolean)) };
    });
    items.push({
      pid: p.pid,
      category: p.category,
      subCategory: p.subCategory,
      name,
      code,
      description: desc,
      imageUrl: img ? abs(img) : null,
      specTables: tables,
      sourceUrl: p.detailUrl,
    });
  } catch (err) {
    console.warn(`Skipped pid ${p.pid}: ${err.message}`);
  }
}

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify({ crawledAt: new Date().toISOString(), count: items.length, items }, null, 2));
console.log(`Wrote ${items.length} products to ${out}`);
