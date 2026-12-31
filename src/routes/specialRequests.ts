import { Router } from 'express';
import multer from 'multer';
import mongoose from 'mongoose';
import { requireAuth } from '../middleware/auth';
import { asyncHandler } from '../utils/asyncHandler';
import { SpecialRequest } from '../models/SpecialRequest';
import { SpecialRequestMessage } from '../models/SpecialRequestMessage';
import { AdminNotification } from '../models/AdminNotification';
import { Customer } from '../models/Customer';
import { emitToRequest, emitToCustomer, emitToAdmins } from '../socket';
import { deleteCloudinaryImage, uploadImageBuffer } from '../utils/cloudinary';

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) return cb(new Error('Only image uploads are allowed'));
    cb(null, true);
  },
});

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^[+]?[\d\s().-]{7,20}$/;

function isPastDate(dateStr: string) {
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return true;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return d < today;
}

async function getOwnedRequest(requestId: string, customerId: string) {
  if (!mongoose.isValidObjectId(requestId)) return null;
  return SpecialRequest.findOne({ _id: requestId, customer_id: customerId });
}

router.post(
  '/',
  requireAuth,
  upload.single('image'),
  asyncHandler(async (req, res) => {
    const { shoot_type, preferred_date, preferred_time, location, description } = req.body ?? {};

    const shootType = String(shoot_type || '').trim();
    const preferredDate = String(preferred_date || '').trim();
    const preferredTime = String(preferred_time || '').trim();
    const loc = String(location || '').trim();
    const desc = String(description || '').trim();

    // Required field validation (budget is intentionally not accepted).
    if (!shootType) return res.status(400).json({ message: 'Photoshoot type is required' });
    if (!desc) return res.status(400).json({ message: 'Description is required' });
    if (!loc) return res.status(400).json({ message: 'Location is required' });
    if (!preferredDate) return res.status(400).json({ message: 'Preferred photoshoot date is required' });
    if (!preferredTime) return res.status(400).json({ message: 'Preferred photoshoot time is required' });

    if (!DATE_RE.test(preferredDate) || Number.isNaN(Date.parse(preferredDate))) {
      return res.status(400).json({ message: 'Preferred date is invalid (expected YYYY-MM-DD)' });
    }
    if (isPastDate(preferredDate)) {
      return res.status(400).json({ message: 'Preferred date cannot be in the past' });
    }
    if (!TIME_RE.test(preferredTime)) {
      return res.status(400).json({ message: 'Preferred time is invalid (expected HH:MM)' });
    }
    if (shootType.length > 120) return res.status(400).json({ message: 'Photoshoot type is too long' });
    if (loc.length > 200) return res.status(400).json({ message: 'Location is too long' });
    if (desc.length > 4000) return res.status(400).json({ message: 'Description is too long' });

    // Ensure customer profile has required contact details (form shows them as compulsory).
    const customer = await Customer.findById(req.user!.id).lean();
    if (!customer) return res.status(404).json({ message: 'Customer profile not found' });
    const fullName = `${String((customer as any).first_name || '').trim()} ${String((customer as any).last_name || '').trim()}`.trim();
    const email = String((customer as any).email || '').trim();
    const phone = String((customer as any).phone || '').trim();
    if (!fullName) return res.status(400).json({ message: 'Full name is required. Please update your profile.' });
    if (!email || !EMAIL_RE.test(email)) return res.status(400).json({ message: 'A valid email address is required. Please update your profile.' });
    if (!phone || !PHONE_RE.test(phone)) return res.status(400).json({ message: 'A valid phone number is required. Please update your profile.' });

    // Simple duplicate-submission guard (same customer + same core fields within short window).
    const recentDuplicate = await SpecialRequest.findOne({
      customer_id: req.user!.id,
      shoot_type: shootType,
      preferred_date: preferredDate,
      preferred_time: preferredTime,
      location: loc,
      description: desc,
      created_at: { $gte: new Date(Date.now() - 2 * 60 * 1000) },
    }).lean();
    if (recentDuplicate) {
      return res.status(409).json({ message: 'This special request was already submitted. Please wait for admin review.', request: recentDuplicate });
    }

    let reference_image_url: string | null = null;
    let reference_image_public_id: string | null = null;
    if (req.file) {
      if (!req.file.mimetype.startsWith('image/')) {
        return res.status(400).json({ message: 'Only image uploads are allowed' });
      }
      const uploaded = await uploadImageBuffer(req.file.buffer, { folder: 'bookmyshoot/special-requests', filename: req.file.originalname });
      reference_image_url = uploaded.url;
      reference_image_public_id = uploaded.publicId;
    }

    const item = await SpecialRequest.create({
      customer_id: req.user!.id,
      shoot_type: shootType,
      preferred_date: preferredDate,
      preferred_time: preferredTime,
      location: loc,
      description: desc,
      reference_image_url,
      reference_image_public_id,
      status: 'pending',
      payment_status: 'unpaid',
      currency: 'GBP',
    });

    // General admin alert for a new request (not a chat message)
    try {
      await AdminNotification.create({
        title: 'New special request submitted',
        body: `${fullName} requested "${item.shoot_type}" for ${preferredDate} ${preferredTime}.`,
        type: 'info',
        is_read: false,
        link: `/admin/dashboard/special-requests?request=${String(item._id)}`,
        metadata: { kind: 'special_request_submitted', special_request_id: String(item._id), customer_id: String(req.user!.id) },
      } as any);
      emitToAdmins('admin:notifications:changed', { type: 'created' });
    } catch {
      /* non-blocking */
    }

    res.status(201).json(item.toJSON());
  })
);

router.get(
  '/mine',
  requireAuth,
  asyncHandler(async (req, res) => {
    const items = await SpecialRequest.find({ customer_id: req.user!.id }).sort({ created_at: -1 });
    res.json(items);
  })
);

// Unread message counts for the logged-in customer (across their requests)
router.get(
  '/unread-summary',
  requireAuth,
  asyncHandler(async (req, res) => {
    const customerId = req.user!.id;
    const rows = await SpecialRequestMessage.aggregate([
      { $match: { customer_id: new mongoose.Types.ObjectId(customerId), sender_role: 'admin', status: { $ne: 'read' } } },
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
  })
);

const editableStatuses = new Set(['pending', 'quoted', 'under_review']);

router.patch(
  '/:id',
  requireAuth,
  upload.single('image'),
  asyncHandler(async (req, res) => {
    const item = await SpecialRequest.findOne({ _id: req.params.id, customer_id: req.user!.id });
    if (!item) return res.status(404).json({ message: 'Special request not found' });
    if (String((item as any).payment_status) === 'paid') {
      return res.status(400).json({ message: 'Paid special requests cannot be edited.' });
    }
    if (!editableStatuses.has(item.status)) {
      return res.status(400).json({ message: 'This request can no longer be edited.' });
    }

    const { shoot_type, preferred_date, preferred_time, location, description } = req.body ?? {};
    const nextShootType = shoot_type !== undefined ? String(shoot_type).trim() : item.shoot_type;
    const nextDescription = description !== undefined ? String(description).trim() : item.description;
    const nextLocation = location !== undefined ? String(location).trim() : String((item as any).location || '');
    const nextDate = preferred_date !== undefined ? String(preferred_date).trim() : String((item as any).preferred_date || '');
    const nextTime = preferred_time !== undefined ? String(preferred_time).trim() : String((item as any).preferred_time || '');

    if (!nextShootType) return res.status(400).json({ message: 'Photoshoot type is required' });
    if (!nextDescription) return res.status(400).json({ message: 'Description is required' });
    if (!nextLocation) return res.status(400).json({ message: 'Location is required' });
    if (!nextDate) return res.status(400).json({ message: 'Preferred photoshoot date is required' });
    if (!nextTime) return res.status(400).json({ message: 'Preferred photoshoot time is required' });
    if (!DATE_RE.test(nextDate) || Number.isNaN(Date.parse(nextDate))) {
      return res.status(400).json({ message: 'Preferred date is invalid (expected YYYY-MM-DD)' });
    }
    if (isPastDate(nextDate)) return res.status(400).json({ message: 'Preferred date cannot be in the past' });
    if (!TIME_RE.test(nextTime)) return res.status(400).json({ message: 'Preferred time is invalid (expected HH:MM)' });

    item.shoot_type = nextShootType;
    item.description = nextDescription;
    (item as any).preferred_date = nextDate;
    (item as any).preferred_time = nextTime;
    (item as any).location = nextLocation;
    // budget_note is intentionally not editable from customer flow.

    if (req.file) {
      const uploaded = await uploadImageBuffer(req.file.buffer, { folder: 'bookmyshoot/special-requests', filename: req.file.originalname });
      if ((item as any).reference_image_public_id) await deleteCloudinaryImage((item as any).reference_image_public_id);
      (item as any).reference_image_url = uploaded.url;
      (item as any).reference_image_public_id = uploaded.publicId;
    }

    await item.save();
    res.json(item.toJSON());
  })
);

router.delete(
  '/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const item = await SpecialRequest.findOne({ _id: req.params.id, customer_id: req.user!.id });
    if (!item) return res.status(404).json({ message: 'Special request not found' });
    if (item.status === 'closed') return res.status(400).json({ message: 'This request has already been withdrawn.' });
    if (String((item as any).payment_status) === 'paid') {
      return res.status(400).json({ message: 'Paid special requests cannot be withdrawn.' });
    }

    if ((item as any).reference_image_public_id) await deleteCloudinaryImage((item as any).reference_image_public_id);
    await SpecialRequest.deleteOne({ _id: item._id });
    res.json({ success: true });
  })
);

// --- Messages (customer side) ---

router.get(
  '/:id/messages',
  requireAuth,
  asyncHandler(async (req, res) => {
    const item = await getOwnedRequest(req.params.id, req.user!.id);
    if (!item) return res.status(404).json({ message: 'Special request not found' });

    // Mark admin messages as delivered when customer fetches the conversation
    const deliveredRes = await SpecialRequestMessage.updateMany(
      { special_request_id: item._id, sender_role: 'admin', status: 'sent' },
      { $set: { status: 'delivered', delivered_at: new Date() } }
    );
    if ((deliveredRes.modifiedCount ?? 0) > 0) {
      emitToRequest(String(item._id), 'special-request:message:read', { requestId: String(item._id), deliveredOnly: true });
      emitToAdmins('special-request:message:read', { requestId: String(item._id), deliveredOnly: true });
    }

    const messages = await SpecialRequestMessage.find({ special_request_id: item._id }).sort({ created_at: 1 });
    res.json(messages);
  })
);

router.post(
  '/:id/messages',
  requireAuth,
  asyncHandler(async (req, res) => {
    const item = await getOwnedRequest(req.params.id, req.user!.id);
    if (!item) return res.status(404).json({ message: 'Special request not found' });

    const message = String(req.body?.message ?? '').trim();
    if (!message) return res.status(400).json({ message: 'Message cannot be empty' });
    if (message.length > 2000) return res.status(400).json({ message: 'Message is too long' });

    const doc = await SpecialRequestMessage.create({
      special_request_id: item._id,
      customer_id: item.customer_id,
      sender_id: req.user!.id,
      sender_role: 'customer',
      message,
      status: 'sent',
    });

    // Special-request chat stays inside the conversation (no general admin notification duplicates)
    const payload = { requestId: String(item._id), message: doc.toJSON() };
    emitToRequest(String(item._id), 'special-request:message:new', payload);
    emitToCustomer(String(item.customer_id), 'special-request:message:new', payload);
    emitToAdmins('special-request:message:new', payload);

    res.status(201).json(doc.toJSON());
  })
);

router.post(
  '/:id/messages/read',
  requireAuth,
  asyncHandler(async (req, res) => {
    const item = await getOwnedRequest(req.params.id, req.user!.id);
    if (!item) return res.status(404).json({ message: 'Special request not found' });

    const now = new Date();
    const result = await SpecialRequestMessage.updateMany(
      { special_request_id: item._id, sender_role: 'admin', status: { $ne: 'read' } },
      { $set: { status: 'read', read_at: now, delivered_at: now } }
    );

    const readPayload = { requestId: String(item._id), readBy: 'customer', readAt: now.toISOString() };
    emitToRequest(String(item._id), 'special-request:message:read', readPayload);
    emitToAdmins('special-request:message:read', readPayload);
    emitToCustomer(String(item.customer_id), 'special-request:message:read', readPayload);

    res.json({ ok: true, updated: result.modifiedCount ?? 0 });
  })
);

export default router;
