import { Router } from 'express';
import multer from 'multer';
import { requireAuth } from '../middleware/auth';
import { asyncHandler } from '../utils/asyncHandler';
import { SpecialRequest } from '../models/SpecialRequest';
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

export default router;
