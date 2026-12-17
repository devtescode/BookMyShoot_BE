import { Router } from 'express';
import { Category } from '../models/Category';
import { Package } from '../models/Package';
import { GalleryImage } from '../models/GalleryImage';
import { Testimonial } from '../models/Testimonial';
import { BusinessSettings } from '../models/BusinessSettings';
import { asyncHandler } from '../utils/asyncHandler';

const router = Router();

router.get('/categories', asyncHandler(async (_req, res) => {
  const items = await Category.find().sort({ sort_order: 1, name: 1 });
  res.json(items);
}));

router.get('/packages', asyncHandler(async (_req, res) => {
  const items = await Package.find().sort({ sort_order: 1, name: 1 }).populate('categories');
  res.json(items);
}));

router.get('/packages/:slug', asyncHandler(async (req, res) => {
  const item = await Package.findOne({ slug: req.params.slug }).populate('categories');
  res.json(item);
}));

router.get('/gallery', asyncHandler(async (_req, res) => {
  const items = await GalleryImage.find().sort({ sort_order: 1, created_at: -1 }).populate('categories');
  res.json(items);
}));

router.get('/testimonials', asyncHandler(async (_req, res) => {
  const items = await Testimonial.find().sort({ sort_order: 1 });
  res.json(items);
}));

router.get('/settings', asyncHandler(async (_req, res) => {
  let settings = await BusinessSettings.findOne({ key: 'main' });
  if (!settings) settings = await BusinessSettings.create({ key: 'main' });
  res.json(settings);
}));

export default router;
