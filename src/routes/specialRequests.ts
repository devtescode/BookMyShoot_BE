import { Router } from 'express';
import multer from 'multer';
import { requireAuth } from '../middleware/auth';
import { asyncHandler } from '../utils/asyncHandler';
import { SpecialRequest } from '../models/SpecialRequest';
import { uploadImageBuffer } from '../utils/cloudinary';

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

export default router;
