import { Router } from 'express';
import { Payment } from '../models/Payment';
import { asyncHandler } from '../utils/asyncHandler';
import { requireAuth } from '../middleware/auth';

const router = Router();

router.get(
  '/mine',
  requireAuth,
  asyncHandler(async (req, res) => {
    const items = await Payment.find({ customer_id: req.user!.id })
      .sort({ created_at: -1 })
      .populate('bookings');
    res.json(items);
  })
);

export default router;
