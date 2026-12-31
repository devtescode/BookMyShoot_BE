import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { Types } from 'mongoose';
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
import { Announcement } from '../models/Announcement';
import { GalleryImage } from '../models/GalleryImage';
import { SpecialRequest } from '../models/SpecialRequest';
import { SpecialRequestMessage } from '../models/SpecialRequestMessage';
import { AdminNotification } from '../models/AdminNotification';
import { emitToRequest, emitToCustomer, emitToAdmins } from '../socket';
import { uploadImageBuffer, deleteCloudinaryImage, extractCloudinaryPublicId } from '../utils/cloudinary';
import { refundStripePayment } from '../utils/paymentService';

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

  const allowedBookingStatuses = ['pending', 'awaiting_payment', 'confirmed', 'completed', 'cancelled', 'rejected', 'refunded'];
  const allowedPaymentStatuses = ['unpaid', 'paid', 'refunded', 'failed'];
  if (patch.booking_status !== undefined && !allowedBookingStatuses.includes(String(patch.booking_status))) {
    return res.status(400).json({ message: 'Invalid booking_status' });
  }
  if (patch.payment_status !== undefined && !allowedPaymentStatuses.includes(String(patch.payment_status))) {
    return res.status(400).json({ message: 'Invalid payment_status' });
  }

  const item = await Booking.findByIdAndUpdate(req.params.id, patch, { new: true }).populate('packages').populate('customers');
  if (!item) return res.status(404).json({ message: 'Booking not found' });
  res.json(item);
}));

// Payments
router.get('/payments', asyncHandler(async (_req, res) => {
  const items = await Payment.find().sort({ created_at: -1 }).populate({
    path: 'bookings',
    populate: [{ path: 'customers' }, { path: 'packages' }],
  }).populate({
    path: 'special_requests',
    populate: [{ path: 'customers' }],
  });
  res.json(items.map((p: any) => {
    const obj = typeof p.toJSON === 'function' ? p.toJSON() : p;
    obj.payment_type = obj.payment_type || (obj.special_request_id ? 'special_request' : 'package');
    return obj;
  }));
}));

router.post('/payments/:id/refund', asyncHandler(async (req, res) => {
  const payment = await Payment.findById(req.params.id);
  if (!payment) return res.status(404).json({ message: 'Payment not found' });
  if (payment.payment_status === 'refunded') {
    return res.status(400).json({ message: 'This payment has already been refunded' });
  }
  if (payment.payment_status !== 'successful') {
    return res.status(400).json({ message: 'Only successful payments can be refunded' });
  }

  try {
    await refundStripePayment(payment);
  } catch (err) {
    console.error('Stripe refund failed:', err);
    return res.status(502).json({ message: 'Stripe could not process the refund. Please try again.' });
  }

  // Atomic guard against concurrent refund requests.
  const refunded = await Payment.findOneAndUpdate(
    { _id: payment._id, payment_status: 'successful' },
    { $set: { payment_status: 'refunded', refunded_at: new Date() } },
    { new: true }
  );
  if (!refunded) return res.status(409).json({ message: 'This payment has already been refunded' });

  if ((payment as any).special_request_id) {
    await SpecialRequest.findByIdAndUpdate((payment as any).special_request_id, {
      payment_status: 'refunded',
      status: 'cancelled',
    });
  } else if (payment.booking_id) {
    await Booking.findByIdAndUpdate(payment.booking_id, { payment_status: 'refunded', booking_status: 'refunded' });
  }
  res.json(refunded);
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

// Notifications
const NOTIFICATION_TYPES = ['info', 'success', 'warning', 'error'] as const;
type NotificationType = typeof NOTIFICATION_TYPES[number];

type AnnouncementInput = { title: string; body: string; type: NotificationType };
type ResolveResult = { ids: string[]; audience: 'all' | 'selected'; error?: string };

function readAnnouncementInput(body: any): AnnouncementInput | { error: string } {
  const title = typeof body?.title === 'string' ? body.title.trim() : '';
  const message = typeof body?.body === 'string' ? body.body.trim() : '';
  if (!title) return { error: 'Title is required' };
  if (!message) return { error: 'Message is required' };
  const type: NotificationType = NOTIFICATION_TYPES.includes(body?.type) ? body.type : 'info';
  return { title, body: message, type };
}

async function resolveRecipients(body: any): Promise<ResolveResult> {
  if (body?.all) {
    const customers = await Customer.find({}, { _id: 1 });
    return { ids: customers.map((c) => String(c._id)), audience: 'all' };
  }

  const requested: string[] = Array.isArray(body?.customer_ids)
    ? body.customer_ids.map(String)
    : body?.customer_id ? [String(body.customer_id)] : [];
  const validIds = Array.from(new Set(requested.filter((id) => Types.ObjectId.isValid(id))));
  if (validIds.length === 0) return { ids: [], audience: 'selected', error: 'Select at least one customer' };

  const customers = await Customer.find({ _id: { $in: validIds } }, { _id: 1 });
  return { ids: customers.map((c) => String(c._id)), audience: 'selected' };
}

async function createAnnouncement(body: any) {
  const input = readAnnouncementInput(body);
  if ('error' in input) return { error: input.error, status: 400 };

  const recipients = await resolveRecipients(body);
  if (recipients.error) return { error: recipients.error, status: 400 };

  const announcement = await Announcement.create({
    ...input,
    audience: recipients.audience,
    recipient_count: recipients.ids.length,
  });

  await Notification.insertMany(
    recipients.ids.map((id) => ({
      customer_id: id,
      announcement_id: announcement._id,
      title: input.title,
      body: input.body,
      type: input.type,
      read: false,
    }))
  );

  return { announcement, recipients: recipients.ids.length };
}

router.get('/notifications', asyncHandler(async (_req, res) => {
  const items = await Announcement.find().sort({ created_at: -1 }).limit(50);
  res.json(items);
}));

router.post('/notifications/send', asyncHandler(async (req, res) => {
  const result = await createAnnouncement(req.body);
  if ('error' in result) return res.status(result.status ?? 400).json({ message: result.error });
  res.status(201).json({ ok: true, recipients: result.recipients, announcement: result.announcement });
}));

// Backwards-compatible alias for older clients
router.post('/notifications/broadcast', asyncHandler(async (req, res) => {
  const result = await createAnnouncement({ ...(req.body ?? {}), all: true });
  if ('error' in result) return res.status(result.status ?? 400).json({ message: result.error });
  res.status(201).json({ ok: true, recipients: result.recipients, announcement: result.announcement });
}));

router.patch('/notifications/:id', asyncHandler(async (req, res) => {
  const input = readAnnouncementInput(req.body);
  if ('error' in input) return res.status(400).json({ message: input.error });

  const announcement = await Announcement.findByIdAndUpdate(
    req.params.id,
    { $set: { title: input.title, body: input.body, type: input.type } },
    { new: true, runValidators: true }
  );
  if (!announcement) return res.status(404).json({ message: 'Announcement not found' });

  // Keep every customer's copy in sync with the edited message.
  await Notification.updateMany(
    { announcement_id: announcement._id },
    { $set: { title: input.title, body: input.body, type: input.type } }
  );

  res.json({ ok: true, announcement });
}));

router.delete('/notifications/:id', asyncHandler(async (req, res) => {
  const announcement = await Announcement.findByIdAndDelete(req.params.id);
  if (!announcement) return res.status(404).json({ message: 'Announcement not found' });

  await Notification.deleteMany({ announcement_id: announcement._id });
  res.json({ ok: true });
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

type SpecialRequestStatus =
  | 'pending'
  | 'under_review'
  | 'quoted'
  | 'awaiting_payment'
  | 'accepted'
  | 'paid'
  | 'confirmed'
  | 'in_progress'
  | 'completed'
  | 'declined'
  | 'rejected'
  | 'closed'
  | 'cancelled';

const ALLOWED_STATUSES = new Set<SpecialRequestStatus>([
  'pending','under_review','quoted','awaiting_payment','accepted','paid','confirmed','in_progress','completed','declined','rejected','closed','cancelled',
]);

const TRANSITIONS: Record<string, Set<string>> = {
  pending: new Set(['under_review','declined','rejected','closed','cancelled']),
  under_review: new Set(['quoted','awaiting_payment','declined','rejected','closed','cancelled']),
  quoted: new Set(['under_review','awaiting_payment','declined','rejected','closed','cancelled']),
  awaiting_payment: new Set(['under_review','quoted','declined','rejected','closed','cancelled']),
  accepted: new Set(['confirmed','in_progress','completed','cancelled','closed']),
  paid: new Set(['confirmed','in_progress','completed','cancelled','closed']),
  confirmed: new Set(['in_progress','completed','cancelled','closed']),
  in_progress: new Set(['completed','cancelled','closed']),
  completed: new Set(['closed']),
  declined: new Set(['under_review','closed']),
  rejected: new Set(['under_review','closed']),
  closed: new Set([]),
  cancelled: new Set(['closed']),
};

function formatPounds(pence: number) {
  return '£' + (Number(pence) / 100).toFixed(2);
}

function normalizePricePence(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const text = String(raw).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0) return null;
  const pence = Math.round(n * 100);
  return Number.isInteger(pence) && pence > 0 ? pence : null;
}

function parsePositivePence(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(String(raw).trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

function resolveAcceptancePrice(body: any, item: any): number | null {
  const pounds = body?.price_gbp ?? body?.price ?? body?.quoted_price_gbp;
  if (pounds !== undefined) return normalizePricePence(pounds);
  const pence = body?.quoted_price_pence ?? body?.proposed_price_pence;
  if (pence !== undefined) return parsePositivePence(pence);
  return typeof item.quoted_price_pence === 'number' && item.quoted_price_pence > 0
    ? item.quoted_price_pence
    : null;
}

async function notifySpecialRequestCustomer(item: any, kind: 'quoted' | 'awaiting_payment' | 'declined' | 'completed' | 'under_review') {
  const shootType = String(item.shoot_type ?? 'special shoot');
  const price = typeof item.quoted_price_pence === 'number' ? formatPounds(item.quoted_price_pence) : null;
  const note = typeof item.admin_note === 'string' && item.admin_note.trim() ? ` Studio note: ${item.admin_note.trim()}` : '';
  const reason = typeof item.rejection_reason === 'string' && item.rejection_reason.trim() ? ` Reason: ${item.rejection_reason.trim()}` : '';

  let payload: { title: string; body: string; type: 'info' | 'success' | 'warning' } | null = null;
  if (kind === 'awaiting_payment') {
    payload = {
      title: 'Your special request was accepted',
      body: `Good news — your "${shootType}" request has been reviewed and accepted.${price ? ` Proposed price: ${price}.` : ''}${note} Please review the details and complete payment from your Special Requests page.`,
      type: 'success',
    };
  } else if (kind === 'quoted') {
    payload = {
      title: 'A quote is ready for your special request',
      body: `Your "${shootType}" request has a custom quote.${price ? ` Proposed price: ${price}.` : ''}${note}`,
      type: 'info',
    };
  } else if (kind === 'declined') {
    payload = {
      title: 'Update on your special request',
      body: `Your "${shootType}" request was declined.${reason || note}`,
      type: 'warning',
    };
  } else if (kind === 'completed') {
    payload = {
      title: 'Your special request is completed',
      body: `Your "${shootType}" special request has been marked as completed.${note}`,
      type: 'success',
    };
  } else if (kind === 'under_review') {
    payload = {
      title: 'Your special request is under review',
      body: `An admin is reviewing your "${shootType}" request.${note}`,
      type: 'info',
    };
  }

  if (!payload) return null;
  await Notification.create({ customer_id: item.customer_id, ...payload, is_read: false, read: false } as any);
  emitToCustomer(String(item.customer_id), 'customer:notifications:changed', { type: 'created', requestId: String(item._id) });
  return payload;
}

router.patch('/special-requests/:id', asyncHandler(async (req, res) => {
  const item = await SpecialRequest.findById(req.params.id).populate('customers');
  if (!item) return res.status(404).json({ message: 'Special request not found' });

  const currentStatus = String((item as any).status) as SpecialRequestStatus;
  const requestedStatusRaw = req.body?.status;
  const requestedStatus = requestedStatusRaw === undefined ? undefined : String(requestedStatusRaw) as SpecialRequestStatus;
  if (requestedStatus !== undefined && !ALLOWED_STATUSES.has(requestedStatus)) {
    return res.status(400).json({ message: 'Invalid special request status' });
  }

  // Never allow manual paid marking through admin edit endpoint.
  if (requestedStatus === 'paid') {
    return res.status(400).json({ message: 'Special requests can only be marked as paid by verified Stripe payment confirmation.' });
  }
  // If already paid, block dangerous regressions.
  if (String((item as any).payment_status) === 'paid' && requestedStatus && ['pending','under_review','quoted','awaiting_payment','declined','rejected','cancelled'].includes(requestedStatus)) {
    return res.status(400).json({ message: 'A paid special request cannot be moved back to an unpaid status.' });
  }

  const note = req.body?.admin_note !== undefined ? String(req.body.admin_note || '').trim() : undefined;
  const rejectionReason = req.body?.rejection_reason !== undefined ? String(req.body.rejection_reason || '').trim() : undefined;
  const pricePenceInput = req.body?.quoted_price_pence ?? req.body?.proposed_price_pence;
  const pricePoundsInput = req.body?.price_gbp ?? req.body?.price ?? req.body?.quoted_price_gbp;
  const parsedPrice =
    pricePoundsInput !== undefined
      ? normalizePricePence(pricePoundsInput)
      : (pricePenceInput !== undefined ? parsePositivePence(pricePenceInput) : undefined);

  const reviewConfirmed = req.body?.review_confirmed;
  const wantsAccept = requestedStatus === 'awaiting_payment' || requestedStatus === 'accepted';

  if (wantsAccept) {
    // Mandatory admin review/confirmation before acceptance.
    const effectivePrice = parsedPrice !== undefined
      ? parsedPrice
      : (typeof (item as any).quoted_price_pence === 'number' && (item as any).quoted_price_pence > 0 ? (item as any).quoted_price_pence : null);
    const effectiveReviewConfirmed = reviewConfirmed === undefined ? Boolean((item as any).review_confirmed) : Boolean(reviewConfirmed);
    if (!effectiveReviewConfirmed) {
      return res.status(400).json({ message: 'Please confirm you have reviewed this special request before accepting it.' });
    }
    if (!Number.isInteger(effectivePrice) || Number(effectivePrice) <= 0) {
      return res.status(400).json({ message: 'A valid positive proposed price is required before accepting a special request.' });
    }
    if (String((item as any).payment_status) === 'paid') {
      return res.status(400).json({ message: 'This special request has already been paid.' });
    }
    // Enforce transition.
    const next = 'awaiting_payment';
    const allowed = TRANSITIONS[currentStatus] || new Set();
    if (currentStatus !== next && !allowed.has(next)) {
      return res.status(400).json({ message: `Cannot move special request from ${currentStatus} to ${next}.` });
    }

    (item as any).quoted_price_pence = effectivePrice;
    (item as any).currency = 'GBP';
    if (note !== undefined) (item as any).admin_note = note || null;
    (item as any).review_confirmed = true;
    (item as any).reviewed_at = (item as any).reviewed_at || new Date();
    (item as any).reviewed_by = req.user?.id || (item as any).reviewed_by || null;
    (item as any).accepted_at = new Date();
    (item as any).status = 'awaiting_payment';
    (item as any).payment_status = (item as any).payment_status === 'failed' ? 'failed' : 'unpaid';
    await item.save();

    // Upsert pending payment row for the approved amount (no Stripe charge here).
    const existingPayment = await Payment.findOne({ special_request_id: item._id });
    if (!existingPayment) {
      await Payment.create({
        payment_type: 'special_request',
        special_request_id: item._id,
        customer_id: item.customer_id,
        amount_pence: effectivePrice,
        currency: 'GBP',
        method: 'card',
        payment_status: 'pending',
        provider: 'stripe',
      } as any);
    } else if (existingPayment.payment_status !== 'successful' && existingPayment.payment_status !== 'refunded') {
      await Payment.updateOne(
        { _id: existingPayment._id },
        { $set: { amount_pence: effectivePrice, currency: 'GBP', payment_type: 'special_request', special_request_id: item._id } }
      );
    }

    const notification = await notifySpecialRequestCustomer(item, 'awaiting_payment');
    return res.json({ ...item.toJSON(), notification });
  }

  // Non-accept updates.
  if (requestedStatus !== undefined) {
    const allowed = TRANSITIONS[currentStatus] || new Set();
    if (requestedStatus !== currentStatus && !allowed.has(requestedStatus)) {
      return res.status(400).json({ message: `Cannot move special request from ${currentStatus} to ${requestedStatus}.` });
    }
    (item as any).status = requestedStatus;
    if (requestedStatus === 'completed') (item as any).completed_at = new Date();
    if (requestedStatus === 'under_review') {
      (item as any).reviewed_at = (item as any).reviewed_at || new Date();
      (item as any).reviewed_by = req.user?.id || (item as any).reviewed_by || null;
    }
    if (requestedStatus === 'declined' || requestedStatus === 'rejected') {
      (item as any).rejection_reason = rejectionReason ?? note ?? (item as any).rejection_reason ?? null;
      (item as any).payment_status = String((item as any).payment_status) === 'paid' ? 'paid' : 'unpaid';
    }
  }

  if (note !== undefined) (item as any).admin_note = note || null;
  if (rejectionReason !== undefined) (item as any).rejection_reason = rejectionReason || null;
  if (parsedPrice !== undefined) {
    if (parsedPrice === null) return res.status(400).json({ message: 'A valid positive proposed price is required.' });
    if (String((item as any).payment_status) === 'paid') return res.status(400).json({ message: 'Cannot change price after payment.' });
    (item as any).quoted_price_pence = parsedPrice;
    (item as any).currency = 'GBP';
  }
  if (reviewConfirmed !== undefined) (item as any).review_confirmed = Boolean(reviewConfirmed);

  await item.save();

  let notification = null;
  if (requestedStatus === 'declined' || requestedStatus === 'rejected') notification = await notifySpecialRequestCustomer(item, 'declined');
  else if (requestedStatus === 'completed') notification = await notifySpecialRequestCustomer(item, 'completed');
  else if (requestedStatus === 'quoted') notification = await notifySpecialRequestCustomer(item, 'quoted');
  else if (requestedStatus === 'under_review') notification = await notifySpecialRequestCustomer(item, 'under_review');

  res.json({ ...item.toJSON(), notification });
}));

// Explicit "accept" action: requires review confirmation + valid price. Moves to awaiting_payment.
router.post('/special-requests/:id/accept', asyncHandler(async (req, res) => {
  const item = await SpecialRequest.findById(req.params.id).populate('customers');
  if (!item) return res.status(404).json({ message: 'Special request not found' });
  const note = req.body?.admin_note !== undefined ? String(req.body.admin_note || '').trim() : undefined;
  const reviewConfirmed = Boolean(req.body?.review_confirmed);
  const effectivePrice = resolveAcceptancePrice(req.body || {}, item);
  if (!reviewConfirmed) return res.status(400).json({ message: 'Please confirm you have reviewed this special request before accepting it.' });
  if (!Number.isInteger(effectivePrice) || Number(effectivePrice) <= 0) return res.status(400).json({ message: 'A valid positive proposed price is required before accepting a special request.' });
  if (String((item as any).payment_status) === 'paid') return res.status(400).json({ message: 'This special request has already been paid.' });
  const currentStatus = String((item as any).status);
  const allowed = TRANSITIONS[currentStatus] || new Set();
  if (currentStatus !== 'awaiting_payment' && !allowed.has('awaiting_payment')) {
    return res.status(400).json({ message: `Cannot move special request from ${currentStatus} to awaiting_payment.` });
  }
  (item as any).quoted_price_pence = effectivePrice;
  (item as any).currency = 'GBP';
  if (note !== undefined) (item as any).admin_note = note || null;
  (item as any).review_confirmed = true;
  (item as any).reviewed_at = (item as any).reviewed_at || new Date();
  (item as any).reviewed_by = req.user?.id || (item as any).reviewed_by || null;
  (item as any).accepted_at = new Date();
  (item as any).status = 'awaiting_payment';
  (item as any).payment_status = (item as any).payment_status === 'failed' ? 'failed' : 'unpaid';
  await item.save();
  const existingPayment = await Payment.findOne({ special_request_id: item._id });
  if (!existingPayment) {
    await Payment.create({ payment_type: 'special_request', special_request_id: item._id, customer_id: item.customer_id, amount_pence: effectivePrice, currency: 'GBP', method: 'card', payment_status: 'pending', provider: 'stripe' } as any);
  } else if (existingPayment.payment_status !== 'successful' && existingPayment.payment_status !== 'refunded') {
    await Payment.updateOne({ _id: existingPayment._id }, { $set: { amount_pence: effectivePrice, currency: 'GBP', payment_type: 'special_request', special_request_id: item._id } });
  }
  const notification = await notifySpecialRequestCustomer(item, 'awaiting_payment');
  res.json({ ok: true, request: item.toJSON(), notification });
}));

// Legacy endpoint kept for compatibility but routed through safe acceptance rules.
router.post('/special-requests/:id/notify-accepted', asyncHandler(async (req, res) => {
  const body = req.body || {};
  const item = await SpecialRequest.findById(req.params.id).populate('customers');
  if (!item) return res.status(404).json({ message: 'Special request not found' });
  const reviewConfirmed = Boolean(body.review_confirmed);
  const effectivePrice = resolveAcceptancePrice(body, item);
  if (!reviewConfirmed) return res.status(400).json({ message: 'Review confirmation is required before accepting a special request.' });
  if (!Number.isInteger(effectivePrice) || Number(effectivePrice) <= 0) return res.status(400).json({ message: 'A valid positive proposed price is required before accepting a special request.' });
  if (String((item as any).payment_status) === 'paid') return res.status(400).json({ message: 'This special request has already been paid.' });
  const currentStatus = String((item as any).status);
  const allowed = TRANSITIONS[currentStatus] || new Set();
  if (currentStatus !== 'awaiting_payment' && !allowed.has('awaiting_payment')) {
    return res.status(400).json({ message: `Cannot move special request from ${currentStatus} to awaiting_payment.` });
  }
  (item as any).quoted_price_pence = effectivePrice;
  (item as any).currency = 'GBP';
  (item as any).review_confirmed = true;
  (item as any).reviewed_at = (item as any).reviewed_at || new Date();
  (item as any).reviewed_by = req.user?.id || (item as any).reviewed_by || null;
  (item as any).accepted_at = new Date();
  (item as any).status = 'awaiting_payment';
  (item as any).payment_status = (item as any).payment_status === 'failed' ? 'failed' : 'unpaid';
  if (typeof body.admin_note === 'string') (item as any).admin_note = body.admin_note.trim() || null;
  await item.save();
  const existingPayment = await Payment.findOne({ special_request_id: item._id });
  if (!existingPayment) {
    await Payment.create({ payment_type: 'special_request', special_request_id: item._id, customer_id: item.customer_id, amount_pence: effectivePrice, currency: 'GBP', method: 'card', payment_status: 'pending', provider: 'stripe' } as any);
  } else if (existingPayment.payment_status !== 'successful' && existingPayment.payment_status !== 'refunded') {
    await Payment.updateOne({ _id: existingPayment._id }, { $set: { amount_pence: effectivePrice, currency: 'GBP', payment_type: 'special_request', special_request_id: item._id } });
  }
  const notification = await notifySpecialRequestCustomer(item, 'awaiting_payment');
  res.json({ ok: true, request: item.toJSON(), notification });
}));

// Explicit "declined" action.
router.post('/special-requests/:id/notify-declined', asyncHandler(async (req, res) => {
  const note = typeof req.body?.admin_note === 'string' ? req.body.admin_note.trim() : '';
  const reason = typeof req.body?.rejection_reason === 'string' ? req.body.rejection_reason.trim() : note;
  const item = await SpecialRequest.findById(req.params.id).populate('customers');
  if (!item) return res.status(404).json({ message: 'Special request not found' });
  if (String((item as any).payment_status) === 'paid') return res.status(400).json({ message: 'A paid special request cannot be declined.' });
  const currentStatus = String((item as any).status);
  const allowed = TRANSITIONS[currentStatus] || new Set();
  if (currentStatus !== 'declined' && !allowed.has('declined') && currentStatus !== 'rejected' && !allowed.has('rejected')) {
    return res.status(400).json({ message: `Cannot decline a special request from status ${currentStatus}.` });
  }
  (item as any).status = 'declined';
  (item as any).admin_note = note || (item as any).admin_note || null;
  (item as any).rejection_reason = reason || null;
  (item as any).payment_status = String((item as any).payment_status) === 'paid' ? 'paid' : 'unpaid';
  await item.save();
  const notification = await notifySpecialRequestCustomer(item, 'declined');
  res.json({ ok: true, request: item.toJSON(), notification });
}));

// Explicit "completed" action.
router.post('/special-requests/:id/notify-completed', asyncHandler(async (req, res) => {
  const note = typeof req.body?.admin_note === 'string' ? req.body.admin_note.trim() : '';
  const item = await SpecialRequest.findById(req.params.id).populate('customers');
  if (!item) return res.status(404).json({ message: 'Special request not found' });
  const currentStatus = String((item as any).status);
  const allowed = TRANSITIONS[currentStatus] || new Set();
  if (currentStatus !== 'completed' && !allowed.has('completed')) {
    return res.status(400).json({ message: `Cannot complete a special request from status ${currentStatus}.` });
  }
  (item as any).status = 'completed';
  (item as any).completed_at = new Date();
  if (note) (item as any).admin_note = note;
  await item.save();
  const notification = await notifySpecialRequestCustomer(item, 'completed');
  res.json({ ok: true, request: item.toJSON(), notification });
}));

// Gallery
router.post('/gallery/upload', upload.single('image'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ message: 'Image file is required (field name: image)' });

  const { title, caption } = req.body ?? {};
  const uploaded = await uploadImageBuffer(req.file.buffer, {
    folder: 'bookmyshoot/gallery',
    filename: req.file.originalname,
  });

  const item = await GalleryImage.create({
    title: title || req.file.originalname.replace(/\.[^.]+$/, ''),
    caption: caption || null,
    image_url: uploaded.url,
    image_public_id: uploaded.publicId,
    category_id: null,
    category_label: null,
    featured: false,
  });
  res.status(201).json(item);
}));

router.patch('/gallery/:id', asyncHandler(async (req, res) => {
  const allowed = ['title', 'caption', 'image_url', 'featured', 'sort_order'] as const;
  const patch: Record<string, unknown> = {};
  for (const k of allowed) if (req.body?.[k] !== undefined) patch[k] = req.body[k];
  const item = await GalleryImage.findByIdAndUpdate(req.params.id, patch, { new: true });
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


// --- Special request messages (admin side) ---

router.get('/special-requests/:id/messages', asyncHandler(async (req, res) => {
  const item = await SpecialRequest.findById(req.params.id).populate('customers');
  if (!item) return res.status(404).json({ message: 'Special request not found' });

  // Mark customer messages as delivered when admin fetches
  const deliveredRes = await SpecialRequestMessage.updateMany(
    { special_request_id: item._id, sender_role: 'customer', status: 'sent' },
    { $set: { status: 'delivered', delivered_at: new Date() } }
  );
  if ((deliveredRes.modifiedCount ?? 0) > 0) {
    emitToRequest(String(item._id), 'special-request:message:read', { requestId: String(item._id), deliveredOnly: true });
    emitToCustomer(String(item.customer_id), 'special-request:message:read', { requestId: String(item._id), deliveredOnly: true });
  }

  const messages = await SpecialRequestMessage.find({ special_request_id: item._id }).sort({ created_at: 1 });
  res.json(messages);
}));

router.post('/special-requests/:id/messages', asyncHandler(async (req, res) => {
  const item = await SpecialRequest.findById(req.params.id).populate('customers');
  if (!item) return res.status(404).json({ message: 'Special request not found' });

  const message = String(req.body?.message ?? '').trim();
  if (!message) return res.status(400).json({ message: 'Message cannot be empty' });
  if (message.length > 2000) return res.status(400).json({ message: 'Message is too long' });

  const doc = await SpecialRequestMessage.create({
    special_request_id: item._id,
    customer_id: item.customer_id,
    sender_id: req.user!.id,
    sender_role: 'admin',
    message,
    status: 'sent',
  });

  // Notify the customer (in-app notification)
  const customerId = (item as any).customer_id?._id ? String((item as any).customer_id._id) : String(item.customer_id);
  await Notification.create({
    customer_id: customerId,
    title: 'New message from BookMyShoot',
    body: `${item.shoot_type}: ${message.slice(0, 120)}${message.length > 120 ? '…' : ''}`,
    type: 'info',
    is_read: false,
    read: false,
    link: '/dashboard/special-requests?request=' + String(item._id),
  });
  emitToCustomer(customerId, 'customer:notifications:changed', { type: 'created' });
  emitToCustomer(customerId, 'customer:notification', { customerId, requestId: String(item._id) });

  const payload = { requestId: String(item._id), message: doc.toJSON() };
  emitToRequest(String(item._id), 'special-request:message:new', payload);
  emitToCustomer(customerId, 'special-request:message:new', payload);
  emitToAdmins('special-request:message:new', payload);

  res.status(201).json(doc.toJSON());
}));

router.post('/special-requests/:id/messages/read', asyncHandler(async (req, res) => {
  const item = await SpecialRequest.findById(req.params.id);
  if (!item) return res.status(404).json({ message: 'Special request not found' });

  const now = new Date();
  const result = await SpecialRequestMessage.updateMany(
    { special_request_id: item._id, sender_role: 'customer', status: { $ne: 'read' } },
    { $set: { status: 'read', read_at: now, delivered_at: now } }
  );

  const readPayload = { requestId: String(item._id), readBy: 'admin', readAt: now.toISOString() };
  emitToRequest(String(item._id), 'special-request:message:read', readPayload);
  emitToCustomer(String(item.customer_id), 'special-request:message:read', readPayload);

  res.json({ ok: true, updated: result.modifiedCount ?? 0 });
}));

router.get('/messages/unread-summary', asyncHandler(async (_req, res) => {
  const rows = await SpecialRequestMessage.aggregate([
    { $match: { sender_role: 'customer', status: { $ne: 'read' } } },
    { $group: { _id: '$special_request_id', count: { $sum: 1 } } },
  ]);
  const byRequest: Record<string, number> = {};
  let total = 0;
  for (const row of rows) {
    const id = String(row._id);
    const count = Number(row.count) || 0;
    byRequest[id] = count;
    total += count;
  }
  res.json({ total, byRequest });
}));

// Admin inbox notifications (general alerts for admin; excludes special-request chat duplicates)
const generalNotificationFilter = {
  $and: [
    { $or: [{ 'metadata.special_request_id': { $exists: false } }, { 'metadata.special_request_id': null }] },
    { title: { $ne: 'New message on a special request' } },
  ],
};

router.get('/message-notifications', asyncHandler(async (req, res) => {
  const filterRaw = String(req.query.filter ?? 'all').toLowerCase();
  const statusFilter = filterRaw === 'unread' ? { is_read: false } : filterRaw === 'read' ? { is_read: true } : {};
  const query = Object.keys(statusFilter).length ? { $and: [generalNotificationFilter, statusFilter] } : generalNotificationFilter;

  const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
  const limit = Math.max(1, Math.min(50, Number.parseInt(String(req.query.limit ?? '4'), 10) || 4));

  if (req.query.paginated === '1') {
    const [items, total, unreadCount] = await Promise.all([
      AdminNotification.find(query).sort({ created_at: -1 }).skip((page - 1) * limit).limit(limit),
      AdminNotification.countDocuments(query),
      AdminNotification.countDocuments({ $and: [generalNotificationFilter, { is_read: false }] }),
    ]);
    return res.json({ items, total, page, totalPages: Math.max(1, Math.ceil(total / limit)), unreadCount, limit });
  }

  const items = await AdminNotification.find(generalNotificationFilter).sort({ created_at: -1 }).limit(200);
  const unreadCount = items.filter((n) => !n.is_read).length;
  res.json(items);
}));

router.get('/message-notifications/unread-count', asyncHandler(async (_req, res) => {
  const unreadCount = await AdminNotification.countDocuments({ $and: [generalNotificationFilter, { is_read: false }] });
  res.json({ unreadCount });
}));

router.post('/message-notifications/read-all', asyncHandler(async (_req, res) => {
  await AdminNotification.updateMany({ is_read: false }, { $set: { is_read: true } });
  emitToAdmins('admin:notifications:changed', { type: 'read-all' });
  res.json({ ok: true });
}));

router.patch('/message-notifications/:id/read', asyncHandler(async (req, res) => {
  const isRead = typeof req.body?.is_read === 'boolean' ? req.body.is_read : true;
  const item = await AdminNotification.findByIdAndUpdate(req.params.id, { $set: { is_read: isRead } }, { new: true });
  if (!item) return res.status(404).json({ message: 'Notification not found' });
  emitToAdmins('admin:notifications:changed', { type: 'read', id: String(item._id), is_read: isRead });
  res.json(item);
}));

router.patch('/message-notifications/:id', asyncHandler(async (req, res) => {
  const patch: Record<string, unknown> = {};
  if (typeof req.body?.is_read === 'boolean') patch.is_read = req.body.is_read;
  const item = await AdminNotification.findByIdAndUpdate(req.params.id, { $set: patch }, { new: true });
  if (!item) return res.status(404).json({ message: 'Notification not found' });
  emitToAdmins('admin:notifications:changed', { type: 'read', id: String(item._id), is_read: item.is_read });
  res.json(item);
}));

export default router;

