import { Router } from 'express';
import { Notification } from '../models/Notification';
import { asyncHandler } from '../utils/asyncHandler';
import { requireAuth } from '../middleware/auth';

const router = Router();

router.get(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const items = await Notification.find({ customer_id: req.user!.id }).sort({ created_at: -1 }).limit(50);
    res.json(items);
  })
);

router.patch(
  '/read-all',
  requireAuth,
  asyncHandler(async (req, res) => {
    await Notification.updateMany({ customer_id: req.user!.id, read: false }, { $set: { read: true } });
    res.json({ ok: true });
  })
);

export default router;
