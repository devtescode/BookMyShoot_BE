import { Router } from 'express';
import { Types } from 'mongoose';
import { Booking } from '../models/Booking';
import { Payment } from '../models/Payment';
import { Package } from '../models/Package';
import { asyncHandler } from '../utils/asyncHandler';
import { requireAuth } from '../middleware/auth';
import { AdminNotification } from '../models/AdminNotification';
import { emitToAdmins } from '../socket';
import { getStripe } from '../config/stripe';
import { refundStripePayment, UNPAYABLE_BOOKING_STATUSES } from '../utils/paymentService';

const router = Router();

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const toMinutes = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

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
    const {
      package_id,
      booking_reference,
      booking_date,
      start_time,
      end_time,
      location,
      customer_notes,
      amount_pence,
      currency,
    } = req.body ?? {};

    if (
      !package_id ||
      !booking_reference ||
      !booking_date ||
      !start_time ||
      !end_time ||
      !location
    ) {
      return res.status(400).json({ message: 'Missing required booking fields' });
    }
    if (!Types.ObjectId.isValid(String(package_id))) {
      return res.status(400).json({ message: 'Invalid package_id' });
    }
    if (String(booking_reference).trim().length > 64) {
      return res.status(400).json({ message: 'booking_reference is too long' });
    }
    if (typeof booking_date !== 'string' || !DATE_RE.test(booking_date) || Number.isNaN(Date.parse(booking_date))) {
      return res.status(400).json({ message: 'Invalid booking_date (expected YYYY-MM-DD)' });
    }
    if (typeof start_time !== 'string' || typeof end_time !== 'string' || !TIME_RE.test(start_time) || !TIME_RE.test(end_time)) {
      return res.status(400).json({ message: 'Invalid time (expected HH:MM)' });
    }
    if (toMinutes(end_time) <= toMinutes(start_time)) {
      return res.status(400).json({ message: 'end_time must be after start_time' });
    }
    if (typeof location !== 'string' || location.trim().length < 3) {
      return res.status(400).json({ message: 'Location is required' });
    }
    if (currency && String(currency).toUpperCase() !== 'GBP') {
      return res.status(400).json({ message: 'Only GBP bookings are supported' });
    }

    // The package price is authoritative — never trust an amount sent by the client.
    const pkg = await Package.findById(package_id);
    if (!pkg) return res.status(400).json({ message: 'Package not found' });
    const authoritativeAmount = Number(pkg.price_pence);
    if (!Number.isInteger(authoritativeAmount) || authoritativeAmount < 100) {
      return res.status(400).json({ message: 'Package price is invalid' });
    }
    if (amount_pence != null && Number(amount_pence) !== authoritativeAmount) {
      return res.status(400).json({ message: 'Booking amount does not match the package price' });
    }

    // Prevent duplicate bookings (and therefore duplicate payment sessions) for the same slot.
    const existingSlot = await Booking.findOne({
      customer_id: req.user!.id,
      booking_date,
      booking_status: { $nin: UNPAYABLE_BOOKING_STATUSES },
      start_time: { $lt: end_time },
      end_time: { $gt: start_time },
    });
    if (existingSlot) {
      return res.status(409).json({ message: 'You already have a booking for this time slot' });
    }

    const booking = await Booking.create({
      customer_id: req.user!.id,
      package_id,
      booking_reference: String(booking_reference).trim(),
      booking_date,
      start_time,
      end_time,
      location: location.trim(),
      customer_notes: customer_notes || null,
      amount_pence: authoritativeAmount,
      currency: 'GBP',
      booking_status: 'awaiting_payment',
      payment_status: 'unpaid',
    });

    // One pending payment row per booking; Stripe Checkout references this row.
    const payment = await Payment.create({
      booking_id: booking._id,
      customer_id: req.user!.id,
      amount_pence: authoritativeAmount,
      currency: 'GBP',
      method: 'card',
      payment_status: 'pending',
      provider: 'stripe',
    });

    try {
      await AdminNotification.create({
        title: 'New booking received',
        body: `${booking.package_name ?? 'Photography session'} · ${booking.booking_date ?? ''} ${booking.booking_time ?? ''}`.trim(),
        type: 'info',
        is_read: false,
        link: `/admin/dashboard/bookings`,
      });
      emitToAdmins('admin:notifications:changed', { type: 'created' });
    } catch { /* non-blocking */ }

    res.status(201).json({ ...booking.toJSON(), payment_id: String(payment._id) });
  })
);

router.patch(
  '/:id/cancel',
  requireAuth,
  asyncHandler(async (req, res) => {
    // Atomically claim cancellation so concurrent cancels / late payment webhooks cannot overwrite.
    const booking = await Booking.findOneAndUpdate(
      {
        _id: req.params.id,
        customer_id: req.user!.id,
        booking_status: { $nin: ['completed', 'cancelled', 'refunded', 'rejected'] },
      },
      { $set: { booking_status: 'cancelled' } },
      { new: true }
    );
    if (!booking) return res.status(404).json({ message: 'Booking not found or cannot be cancelled' });

    let payment = await Payment.findOne({ booking_id: booking._id });
    if (payment?.payment_status === 'pending' && payment.stripe_session_id) {
      // Expire any open checkout session so the customer cannot pay for a cancelled booking.
      try {
        await getStripe().checkout.sessions.expire(payment.stripe_session_id);
      } catch {
        // Session may already be expired or completed; ignore.
      }
      await Payment.findOneAndUpdate(
        { _id: payment._id, payment_status: 'pending' },
        {
          $set: {
            payment_status: 'failed',
            failure_reason: 'Booking cancelled before payment',
            stripe_session_id: null,
          },
        }
      );
      // Re-read: a webhook may have settled the payment while the session was being expired.
      payment = await Payment.findById(payment._id);
    }

    if (payment?.payment_status === 'successful') {
      try {
        await refundStripePayment(payment);
      } catch (err) {
        console.error('Stripe refund on cancellation failed:', err);
        return res.status(502).json({
          message: 'We could not process your refund with Stripe. Please contact the studio.',
        });
      }
      await Payment.findOneAndUpdate(
        { _id: payment._id, payment_status: 'successful' },
        { $set: { payment_status: 'refunded', refunded_at: new Date() } }
      );
      await Booking.updateOne({ _id: booking._id }, { $set: { payment_status: 'refunded' } });
    }

    res.json((await Booking.findById(booking._id))?.toJSON() ?? booking.toJSON());
  })
);

export default router;
