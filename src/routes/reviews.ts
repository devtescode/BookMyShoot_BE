import { Router } from 'express';
import { Review } from '../models/Review';
import { Booking } from '../models/Booking';
import { asyncHandler } from '../utils/asyncHandler';
import { requireAuth } from '../middleware/auth';

const router = Router();

// Public: GET /api/reviews?approved=true
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const filter: Record<string, unknown> = {};
    if (req.query.approved === 'true') filter.approved = true;
    if (req.query.approved === 'false') filter.approved = false;
    // If no auth and no explicit filter, default to approved only for safety
    if (req.query.approved === undefined) filter.approved = true;
    const items = await Review.find(filter)
      .sort({ created_at: -1 })
      .limit(24)
      .populate('customers')
      .populate('packages');
    res.json(items);
  })
);

router.get(
  '/mine',
  requireAuth,
  asyncHandler(async (req, res) => {
    const items = await Review.find({ customer_id: req.user!.id })
      .sort({ created_at: -1 })
      .populate('packages');
    res.json(items);
  })
);

router.post(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { package_id, booking_id, rating, title, body } = req.body ?? {};
    if (!booking_id || !rating || !body) {
      return res.status(400).json({ message: 'booking_id, rating and body are required' });
    }

    const booking = await Booking.findOne({ _id: booking_id, customer_id: req.user!.id });
    if (!booking) return res.status(404).json({ message: 'Booking not found' });
    if (booking.booking_status !== 'completed') {
      return res.status(400).json({ message: 'Reviews can only be left for completed shoots' });
    }

    const existing = await Review.findOne({ booking_id, customer_id: req.user!.id });
    if (existing) return res.status(409).json({ message: 'You have already reviewed this booking' });

    const review = await Review.create({
      customer_id: req.user!.id,
      package_id: package_id || booking.package_id,
      booking_id,
      rating,
      title: title || null,
      body,
      approved: false,
    });

    res.status(201).json(review.toJSON());
  })
);

export default router;
