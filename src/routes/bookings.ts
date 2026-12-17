import { Router } from 'express';
import { Booking } from '../models/Booking';
import { Payment } from '../models/Payment';
import { Notification } from '../models/Notification';
import { Package } from '../models/Package';
import { asyncHandler } from '../utils/asyncHandler';
import { requireAuth } from '../middleware/auth';

const router = Router();

router.get(
  '/mine',
  requireAuth,
  asyncHandler(async (req, res) => {
    const items = await Booking.find({ customer_id: req.user!.id })
      .sort({ booking_date: -1, created_at: -1 })
      .populate('packages');
    res.json(items);
  })
);

router.post(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { package_id, booking_reference, booking_date, start_time, end_time, location, customer_notes, amount_pence, currency } = req.body ?? {};
    if (!package_id || !booking_reference || !booking_date || !start_time || !end_time || !location || amount_pence == null) {
      return res.status(400).json({ message: 'Missing required booking fields' });
    }

    const pkg = await Package.findById(package_id);
    if (!pkg) return res.status(400).json({ message: 'Package not found' });

    const booking = await Booking.create({
      customer_id: req.user!.id,
      package_id,
      booking_reference,
      booking_date,
      start_time,
      end_time,
      location,
      customer_notes: customer_notes || null,
      amount_pence,
      currency: currency || 'GBP',
      booking_status: 'pending',
      payment_status: 'unpaid',
    });

    await Payment.create({
      booking_id: booking._id,
      customer_id: req.user!.id,
      amount_pence,
      currency: currency || 'GBP',
      method: 'card',
      payment_status: 'pending',
      provider: 'stripe',
    });


    res.status(201).json(booking.toJSON());
  })
);

router.patch(
  '/:id/cancel',
  requireAuth,
  asyncHandler(async (req, res) => {
    const booking = await Booking.findOne({ _id: req.params.id, customer_id: req.user!.id });
    if (!booking) return res.status(404).json({ message: 'Booking not found' });
    if (['completed', 'cancelled', 'refunded', 'rejected'].includes(String(booking.booking_status))) {
      return res.status(400).json({ message: 'This booking cannot be cancelled' });
    }
    booking.booking_status = 'cancelled';
    await booking.save();
    res.json(booking.toJSON());
  })
);

export default router;
