import express from 'express';
import {
  getProducts,
  getProductById,
  getCategoryTree,
  createProduct,
  updateProduct,
  deleteProduct,
  uploadImage,
} from '../controllers/productController.js';
import { protect, adminOnly } from '../middleware/auth.js';
import { upload } from '../middleware/upload.js';

const router = express.Router();

router.get('/', getProducts);
router.get('/categories', getCategoryTree);
router.get('/:id', getProductById);

router.post('/', protect, adminOnly, upload.array('images', 5), createProduct);
router.put('/:id', protect, adminOnly, upload.array('images', 5), updateProduct);
router.delete('/:id', protect, adminOnly, deleteProduct);

router.post('/upload-image', protect, adminOnly, upload.single('image'), uploadImage);

export default router;
