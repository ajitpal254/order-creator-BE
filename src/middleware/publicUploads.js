import express from 'express';

/**
 * H1 (review fix) — public file serving for the uploads directory.
 *
 * The uploads dir (local storage driver) holds three kinds of files:
 *   1. `prod_<ts>_<hex>.<jpg|png|webp>` — admin-uploaded PRODUCT IMAGES.
 *      Their URLs are stored on Product.images and returned by the
 *      public catalog (GET /api/products is unauthenticated), so these
 *      — and only these — are legitimately public.
 *   2. `pay_<ts>_<hex>.*` — payment proofs (and order-vault uploads,
 *      which share the proof middleware). Sensitive: served ONLY via
 *      the authenticated GET /api/payments/:id/proof route and the
 *      order document vault download route.
 *   3. `order-docs/<orderId>/<type>_v<n>.pdf` — generated order
 *      documents under PREDICTABLE paths. Sensitive: served ONLY via
 *      GET /api/orders/:id/documents/:docId/download (owner/staff).
 *
 * Previously server.js mounted the whole directory with
 * express.static, so (2) and (3) were fetchable without any login.
 * This handler keeps (1) public and lets everything else fall through
 * to the API 404 handler.
 */
const PRODUCT_IMAGE_PATTERN = /^prod_[A-Za-z0-9_-]+\.(?:jpe?g|png|webp)$/i;

export const isPublicUploadPath = (requestPath) => {
  const name = decodeURIComponent(requestPath || '').replace(/^\/+/, '');
  return PRODUCT_IMAGE_PATTERN.test(name);
};

export const createPublicUploadsHandler = (uploadPath) => {
  const serveStatic = express.static(uploadPath, { index: false, fallthrough: true });
  return (req, res, next) => {
    if (!isPublicUploadPath(req.path)) return next();
    return serveStatic(req, res, next);
  };
};
