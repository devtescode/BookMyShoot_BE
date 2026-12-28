import { Router } from 'express';
import multer from 'multer';
import mongoose from 'mongoose';
import { requireAuth } from '../middleware/auth';
import { asyncHandler } from '../utils/asyncHandler';
import { SpecialRequest } from '../models/SpecialRequest';
import { SpecialRequestMessage } from '../models/SpecialRequestMessage';
import { Notification } from '../models/Notification';
import { AdminNotification } from '../models/AdminNotification';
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

async function getOwnedRequest(requestId: string, customerId: string) {
  if (!mongoose.isValidObjectId(requestId)) return null;
  return SpecialRequest.findOne({ _id: requestId, customer_id: customerId });
}

router.post(
  '/',
  requireAuth,
  upload.single('image'),
  asyncHandler(async (req, res) => {
    const { shoot_type, preferred_date, preferred_time, location, description, budget_note } = req.body ?? {};
    if (!shoot_type || !String(shoot_type).trim()) return res.status(400).json({ message: 'Shoot type is required' });
    if (!description || !String(description).trim()) return res.status(400).json({ message: 'Please describe the shoot you want' });

    let reference_image_url: string | null = null;
    let reference_image_public_id: string | null = null;
    if (req.file) {
      const uploaded = await uploadImageBuffer(req.file.buffer, { folder: 'bookmyshoot/special-requests', filename: req.file.originalname });
      reference_image_url = uploaded.url;
      reference_image_public_id = uploaded.publicId;
    }

    const item = await SpecialRequest.create({
      customer_id: req.user!.id,
      shoot_type: String(shoot_type).trim(),
      preferred_date: preferred_date ? String(preferred_date) : null,
      preferred_time: preferred_time ? String(preferred_time) : null,
      location: location ? String(location).trim() : '',
      description: String(description).trim(),
      reference_image_url,
      reference_image_public_id,
      budget_note: budget_note ? String(budget_note).trim() : null,
      status: 'pending',
    });

    // General admin alert for a new request (not a chat message)
    try {
      await AdminNotification.create({
        title: 'New special request submitted',
        body: `Shoot type: ${item.shoot_type}`,
        type: 'info',
        is_read: false,
        link: `/admin/dashboard/special-requests?request=${String(item._id)}`,
      });
      emitToAdmins('admin:notifications:changed', { type: 'created' });
    } catch { /* non-blocking */ }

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

const editableStatuses = new Set(['pending', 'quoted']);

router.patch(
  '/:id',
  requireAuth,
  upload.single('image'),
  asyncHandler(async (req, res) => {
    const item = await SpecialRequest.findOne({ _id: req.params.id, customer_id: req.user!.id });
    if (!item) return res.status(404).json({ message: 'Special request not found' });
    if (!editableStatuses.has(item.status)) {
      return res.status(400).json({ message: 'This request can no longer be edited.' });
    }

    const { shoot_type, preferred_date, preferred_time, location, description, budget_note } = req.body ?? {};
    const nextShootType = shoot_type !== undefined ? String(shoot_type).trim() : item.shoot_type;
    const nextDescription = description !== undefined ? String(description).trim() : item.description;
    if (!nextShootType) return res.status(400).json({ message: 'Shoot type is required' });
    if (!nextDescription) return res.status(400).json({ message: 'Please describe the shoot you want' });

    item.shoot_type = nextShootType;
    item.description = nextDescription;
    item.preferred_date = preferred_date !== undefined ? (preferred_date ? String(preferred_date) : null) : item.preferred_date;
    item.preferred_time = preferred_time !== undefined ? (preferred_time ? String(preferred_time) : null) : item.preferred_time;
    item.location = location !== undefined ? (location ? String(location).trim() : '') : item.location;
    item.budget_note = budget_note !== undefined ? (budget_note ? String(budget_note).trim() : null) : item.budget_note;

    if (req.file) {
      const uploaded = await uploadImageBuffer(req.file.buffer, { folder: 'bookmyshoot/special-requests', filename: req.file.originalname });
      if (item.reference_image_public_id) await deleteCloudinaryImage(item.reference_image_public_id);
      item.reference_image_url = uploaded.url;
      item.reference_image_public_id = uploaded.publicId;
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

    if (item.reference_image_public_id) await deleteCloudinaryImage(item.reference_image_public_id);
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
