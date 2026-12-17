import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { requireAuth, requireAdmin } from '../middleware/auth';
import { asyncHandler } from '../utils/asyncHandler';
import { Booking } from '../models/Booking';
import { Payment } from '../models/Payment';
import { Customer } from '../models/Customer';
import { Review } from '../models/Review';
import { Category } from '../models/Category';
import { Package } from '../models/Package';
import { BusinessSettings } from '../models/BusinessSettings';
import { Notification } from '../models/Notification';
import { GalleryImage } from '../models/GalleryImage';
import { SpecialRequest } from '../models/SpecialRequest';
import { uploadImageBuffer, deleteCloudinaryImage, extractCloudinaryPublicId } from '../utils/cloudinary';

const router = Router();

const uploadsDir = path.resolve(process.cwd(), 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) {
      return cb(new Error('Only image uploads are allowed'));
    }
    cb(null, true);
  },
});

// All admin routes require auth + admin role
router.use(requireAuth, requireAdmin);

// Bookings
router.get('/bookings', asyncHandler(async (_req, res) => {
  const items = await Booking.find()
    .sort({ created_at: -1 })
    .populate('packages')
    .populate('customers');
  res.json(items);
}));

router.patch('/bookings/:id', asyncHandler(async (req, res) => {
  const allowed = ['booking_status', 'payment_status', 'booking_date', 'start_time', 'end_time', 'internal_notes', 'location'] as const;
  const patch: Record<string, unknown> = {};
  for (const k of allowed) if (req.body?.[k] !== undefined) patch[k] = req.body[k];
  const item = await Booking.findByIdAndUpdate(req.params.id, patch, { new: true }).populate('packages').populate('customers');
  if (!item) return res.status(404).json({ message: 'Booking not found' });
  res.json(item);
}));

// Payments
router.get('/payments', asyncHandler(async (_req, res) => {
  const items = await Payment.find().sort({ created_at: -1 }).populate('bookings');
  res.json(items);
}));

router.post('/payments/:id/refund', asyncHandler(async (req, res) => {
  const payment = await Payment.findById(req.params.id);
  if (!payment) return res.status(404).json({ message: 'Payment not found' });
  payment.payment_status = 'refunded';
  payment.refunded_at = new Date();
  await payment.save();

  await Booking.findByIdAndUpdate(payment.booking_id, { payment_status: 'refunded', booking_status: 'refunded' });
  res.json(payment);
}));

// Customers
router.get('/customers', asyncHandler(async (_req, res) => {
  const items = await Customer.find().sort({ created_at: -1 });
  res.json(items);
}));

router.patch('/customers/:id', asyncHandler(async (req, res) => {
  const allowed = ['account_status', 'first_name', 'last_name', 'phone'] as const;
  const patch: Record<string, unknown> = {};
  for (const k of allowed) if (req.body?.[k] !== undefined) patch[k] = req.body[k];
  const item = await Customer.findByIdAndUpdate(req.params.id, patch, { new: true });
  if (!item) return res.status(404).json({ message: 'Customer not found' });
  res.json(item);
}));

// Reviews
router.get('/reviews', asyncHandler(async (_req, res) => {
  const items = await Review.find().sort({ created_at: -1 }).populate('customers').populate('packages');
  res.json(items);
}));

router.patch('/reviews/:id', asyncHandler(async (req, res) => {
  const allowed = ['approved', 'admin_reply', 'title', 'body', 'rating'] as const;
  const patch: Record<string, unknown> = {};
  for (const k of allowed) if (req.body?.[k] !== undefined) patch[k] = req.body[k];
  const item = await Review.findByIdAndUpdate(req.params.id, patch, { new: true }).populate('customers').populate('packages');
  if (!item) return res.status(404).json({ message: 'Review not found' });
  res.json(item);
}));

router.delete('/reviews/:id', asyncHandler(async (req, res) => {
  await Review.findByIdAndDelete(req.params.id);
  res.json({ ok: true });
}));

// Categories
router.post('/categories', asyncHandler(async (req, res) => {
  const { name, slug, description, cover_image_url, cover_image_public_id, sort_order } = req.body ?? {};
  if (!name || !slug) return res.status(400).json({ message: 'name and slug are required' });
  const item = await Category.create({
    name,
    slug,
    description: description ?? null,
    cover_image_url: cover_image_url ?? null,
    cover_image_public_id: cover_image_public_id ?? (cover_image_url ? extractCloudinaryPublicId(String(cover_image_url)) : null),
    sort_order: sort_order ?? 0,
  });
  res.status(201).json(item);
}));

router.patch('/categories/:id', asyncHandler(async (req, res) => {
  const allowed = ['name', 'slug', 'description', 'cover_image_url', 'cover_image_public_id', 'sort_order'] as const;
  const patch: Record<string, unknown> = {};
  for (const k of allowed) if (req.body?.[k] !== undefined) patch[k] = req.body[k];

  const existing = await Category.findById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Category not found' });

  // If cover image changed, delete old Cloudinary image (best effort)
  const nextUrl = patch.cover_image_url !== undefined ? String(patch.cover_image_url || '') : String((existing as any).cover_image_url || '');
  const prevUrl = String((existing as any).cover_image_url || '');
  const nextPublicId = patch.cover_image_public_id !== undefined
    ? String(patch.cover_image_public_id || '')
    : (patch.cover_image_url !== undefined ? (extractCloudinaryPublicId(nextUrl) || '') : String((existing as any).cover_image_public_id || ''));
  if (patch.cover_image_public_id !== undefined || patch.cover_image_url !== undefined) {
    patch.cover_image_public_id = nextPublicId || null;
  }

  const prevPublicId = String((existing as any).cover_image_public_id || '') || extractCloudinaryPublicId(prevUrl) || '';
  const coverChanged = (patch.cover_image_url !== undefined && nextUrl !== prevUrl) || (patch.cover_image_public_id !== undefined && nextPublicId !== prevPublicId);
  if (coverChanged && prevPublicId && prevPublicId !== nextPublicId) {
    await deleteCloudinaryImage(prevPublicId);
  }

  const item = await Category.findByIdAndUpdate(req.params.id, patch, { new: true });
  res.json(item);
}));

router.delete('/categories/:id', asyncHandler(async (req, res) => {
  const item = await Category.findById(req.params.id);
  if (item) {
    const publicId = String((item as any).cover_image_public_id || '') || extractCloudinaryPublicId(String((item as any).cover_image_url || ''));
    await deleteCloudinaryImage(publicId);
    await item.deleteOne();
  }
  // Uncategorise related items (don't delete them)
  await Package.updateMany({ category_id: req.params.id }, { $set: { category_id: null } });
  await GalleryImage.updateMany({ category_id: req.params.id }, { $set: { category_id: null } });
  res.json({ ok: true });
}));

// Packages
router.post('/packages', asyncHandler(async (req, res) => {
  const body = req.body ?? {};
  if (!body.name || !body.slug || !body.description) return res.status(400).json({ message: 'name, slug and description are required' });
  const item = await Package.create({
    name: body.name,
    slug: body.slug,
    tagline: body.tagline ?? null,
    description: body.description,
    price_pence: body.price_pence ?? 0,
    duration_minutes: body.duration_minutes ?? 60,
    num_edited_photos: body.num_edited_photos ?? 0,
    inclusions: Array.isArray(body.inclusions) ? body.inclusions : [],
    cover_image_url: body.cover_image_url ?? null,
    cover_image_public_id: body.cover_image_public_id ?? (body.cover_image_url ? extractCloudinaryPublicId(String(body.cover_image_url)) : null),
    category_id: body.category_id || null,
    featured: Boolean(body.featured),
    available: body.available !== false,
    sort_order: body.sort_order ?? 0,
  });
  res.status(201).json(item);
}));

router.patch('/packages/:id', asyncHandler(async (req, res) => {
  const allowed = ['name', 'slug', 'tagline', 'description', 'price_pence', 'duration_minutes', 'num_edited_photos', 'inclusions', 'cover_image_url', 'category_id', 'featured', 'available', 'sort_order'] as const;
  const patch: Record<string, unknown> = {};
  for (const k of allowed) if (req.body?.[k] !== undefined) patch[k] = req.body[k];
  if (patch.category_id === '') patch.category_id = null;
  if (patch.category_label === '') patch.category_label = null;
  const item = await Package.findByIdAndUpdate(req.params.id, patch, { new: true }).populate('categories');
  if (!item) return res.status(404).json({ message: 'Package not found' });
  res.json(item);
}));

router.delete('/packages/:id', asyncHandler(async (req, res) => {
  const item = await Package.findById(req.params.id);
  if (item) {
    const publicId = String((item as any).cover_image_public_id || '') || extractCloudinaryPublicId(String((item as any).cover_image_url || ''));
    await deleteCloudinaryImage(publicId);
    await item.deleteOne();
  }
  res.json({ ok: true });
}));

// Settings
router.patch('/settings', asyncHandler(async (req, res) => {
  const allowed = ['business_name', 'business_email', 'contact_phone', 'business_location', 'instagram_url', 'facebook_url', 'twitter_url', 'booking_policy', 'cancellation_policy', 'payment_configured', 'email_notifications', 'sms_notifications'] as const;
  const patch: Record<string, unknown> = {};
  for (const k of allowed) if (req.body?.[k] !== undefined) patch[k] = req.body[k];
  const item = await BusinessSettings.findOneAndUpdate({ key: 'main' }, { $set: patch, $setOnInsert: { key: 'main' } }, { new: true, upsert: true });
  res.json(item);
}));

// Notifications broadcast
router.post('/notifications/broadcast', asyncHandler(async (req, res) => {
  const { title, body, type } = req.body ?? {};
  if (!title || !body) return res.status(400).json({ message: 'title and body are required' });
  const customers = await Customer.find({}, { _id: 1 });
  if (customers.length === 0) return res.json({ ok: true, recipients: 0 });
  const docs = customers.map((c) => ({ customer_id: c._id, title, body, type: type || 'info', read: false }));
  await Notification.insertMany(docs);
  res.json({ ok: true, recipients: docs.length });
}));

// Generic image upload (returns Cloudinary URL + public_id)
router.post('/uploads/image', upload.single('image'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ message: 'Image file is required (field name: image)' });
  const folder = typeof req.body?.folder === 'string' && req.body.folder.trim()
    ? `bookmyshoot/${req.body.folder.trim().replace(/[^a-zA-Z0-9/_-]/g, '')}`
    : 'bookmyshoot/uploads';
  const uploaded = await uploadImageBuffer(req.file.buffer, {
    folder,
    filename: req.file.originalname,
  });
  res.status(201).json({ url: uploaded.url, public_id: uploaded.publicId });
}));

// Special shoot requests
router.get('/special-requests', asyncHandler(async (_req, res) => {
  const items = await SpecialRequest.find().sort({ created_at: -1 }).populate('customers');
  res.json(items);
}));

router.patch('/special-requests/:id', asyncHandler(async (req, res) => {
  const allowed = ['status', 'quoted_price_pence', 'admin_note'] as const;
  const patch: Record<string, unknown> = {};
  for (const k of allowed) if (req.body?.[k] !== undefined) patch[k] = req.body[k];

  const item = await SpecialRequest.findByIdAndUpdate(req.params.id, patch, { new: true }).populate('customers');
  if (!item) return res.status(404).json({ message: 'Special request not found' });

  // Notify customer when a quote is sent or status changes meaningfully
  if (patch.status === 'quoted' || patch.quoted_price_pence !== undefined) {
    const price = (item as any).quoted_price_pence;
    const priceText = typeof price === 'number' ? ` Quoted price: £${(price / 100).toFixed(2)}.` : '';
    await Notification.create({
      customer_id: (item as any).customer_id,
      title: 'Special shoot request update',
      body: `Your special shoot request "${(item as any).shoot_type}" was updated.${priceText}${(item as any).admin_note ? ` Note: ${(item as any).admin_note}` : ''}`,
      type: 'info',
      read: false,
    });
  } else if (patch.status === 'declined' || patch.status === 'closed') {
    await Notification.create({
      customer_id: (item as any).customer_id,
      title: 'Special shoot request update',
      body: `Your special shoot request "${(item as any).shoot_type}" was marked as ${patch.status}.`,
      type: 'info',
      read: false,
    });
  }

  res.json(item);
}));

// Gallery
router.post('/gallery/upload', upload.single('image'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ message: 'Image file is required (field name: image)' });

  const { title, caption, category_id, category_label } = req.body ?? {};
  const uploaded = await uploadImageBuffer(req.file.buffer, {
    folder: 'bookmyshoot/gallery',
    filename: req.file.originalname,
  });

  const item = await GalleryImage.create({
    title: title || req.file.originalname.replace(/\.[^.]+$/, ''),
    caption: caption || null,
    image_url: uploaded.url,
    image_public_id: uploaded.publicId,
    category_id: category_id || null,
    category_label: (typeof category_label === 'string' ? category_label.trim() : '') || null,
    featured: false,
  });
  res.status(201).json(item);
}));

router.patch('/gallery/:id', asyncHandler(async (req, res) => {
  const allowed = ['title', 'caption', 'image_url', 'category_id', 'category_label', 'featured', 'sort_order'] as const;
  const patch: Record<string, unknown> = {};
  for (const k of allowed) if (req.body?.[k] !== undefined) patch[k] = req.body[k];
  if (patch.category_id === '') patch.category_id = null;
  const item = await GalleryImage.findByIdAndUpdate(req.params.id, patch, { new: true }).populate('categories');
  if (!item) return res.status(404).json({ message: 'Gallery image not found' });
  res.json(item);
}));

router.delete('/gallery/:id', asyncHandler(async (req, res) => {
  const item = await GalleryImage.findById(req.params.id);
  if (!item) return res.status(404).json({ message: 'Gallery image not found' });

  const publicId = (item as any).image_public_id || extractCloudinaryPublicId(String(item.image_url));
  await deleteCloudinaryImage(publicId);

  // Best-effort local file cleanup for legacy local uploads
  try {
    const url = new URL(String(item.image_url));
    const localPath = path.resolve(process.cwd(), `.${url.pathname}`);
    if (localPath.startsWith(uploadsDir) && fs.existsSync(localPath)) fs.unlinkSync(localPath);
  } catch {
    // ignore file cleanup errors
  }

  await item.deleteOne();
  res.json({ ok: true });
}));

export default router;
