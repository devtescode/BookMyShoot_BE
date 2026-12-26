import { Router } from 'express';
import { Types } from 'mongoose';
import { Booking } from '../models/Booking';
import { Payment } from '../models/Payment';
import { Customer } from '../models/Customer';
import { asyncHandler } from '../utils/asyncHandler';
import { requireAuth } from '../middleware/auth';
import { getFrontendUrl, getStripe, STRIPE_CURRENCY } from '../config/stripe';
import { fulfillPaidPayment, markPaymentFailed, UNPAYABLE_BOOKING_STATUSES } from '../utils/paymentService';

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

/** Create (or reuse) a Stripe Checkout Session for an existing unpaid booking. */
async function createCheckout(req: any, res: any) {
  const bookingId = req.body?.booking_id;
  if (!bookingId || !Types.ObjectId.isValid(String(bookingId))) {
    return res.status(400).json({ message: 'A valid booking_id is required' });
  }

  const booking = await Booking.findOne({ _id: bookingId, customer_id: req.user!.id }).populate('packages');
  if (!booking) return res.status(404).json({ message: 'Booking not found' });
  if (UNPAYABLE_BOOKING_STATUSES.includes(String(booking.booking_status)) || booking.booking_status === 'completed') {
    return res.status(400).json({ message: 'This booking can no longer be paid for' });
  }

  let payment = await Payment.findOne({ booking_id: booking._id });
  if (!payment) {
    // Legacy booking created before Stripe checkout existed: create its single payment row.
    payment = await Payment.create({
      booking_id: booking._id,
      customer_id: req.user!.id,
      amount_pence: booking.amount_pence,
      currency: booking.currency || 'GBP',
      method: 'card',
      payment_status: 'pending',
      provider: 'stripe',
    });
  }

  if (payment.payment_status === 'successful' || String(booking.payment_status) === 'paid') {
    return res.json({
      already_paid: true,
      booking: booking.toJSON(),
      payment: payment.toJSON(),
    });
  }
  if (payment.payment_status === 'refunded') {
    return res.status(400).json({ message: 'This payment has been refunded' });
  }

  const stripe = getStripe();

  // Reuse an open checkout session to prevent duplicate sessions / double payment.
  if (payment.stripe_session_id) {
    try {
      const existing = await stripe.checkout.sessions.retrieve(payment.stripe_session_id);
      const notExpired = !existing.expires_at || existing.expires_at * 1000 > Date.now() + 60_000;
      if (existing.status === 'open' && existing.url && notExpired) {
        return res.json({
          sessionId: existing.id,
          url: existing.url,
          payment_id: String(payment._id),
          booking_id: String(booking._id),
          amount_pence: booking.amount_pence,
          currency: booking.currency || 'GBP',
        });
      }
    } catch {
      // Session no longer exists or belongs to a different mode; create a fresh one.
    }
  }

  // Amount and currency come exclusively from the DB (derived from the package price).
  const amount = Number(booking.amount_pence);
  if (!Number.isInteger(amount) || amount < 100 || amount > 99_999_999) {
    return res.status(400).json({ message: 'Invalid payment amount' });
  }
  const currency = String(booking.currency || 'GBP').toLowerCase();
  if (currency !== STRIPE_CURRENCY) {
    return res.status(400).json({ message: 'Unsupported payment currency' });
  }

  const customer = await Customer.findById(req.user!.id);
  const frontendUrl = getFrontendUrl();
  const attempt = (Number(payment.checkout_attempt) || 0) + 1;
  const packageName = (booking as any).packages?.name || 'Photoshoot booking';

  const session = await stripe.checkout.sessions.create(
    {
      mode: 'payment',
      // Stripe automatically presents payment methods enabled for the account & currency.
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency,
            unit_amount: amount,
            product_data: {
              name: `${packageName} — BookMyShoot`,
              description: `Booking ${booking.booking_reference} on ${booking.booking_date}`,
            },
          },
        },
      ],
      customer_email: customer?.email || req.user!.email,
      client_reference_id: String(booking._id),
      metadata: {
        booking_id: String(booking._id),
        payment_id: String(payment._id),
        booking_reference: booking.booking_reference,
        customer_id: String(booking.customer_id),
      },
      payment_intent_data: {
        description: `BookMyShoot ${booking.booking_reference}`,
        metadata: {
          booking_id: String(booking._id),
          payment_id: String(payment._id),
          booking_reference: booking.booking_reference,
          customer_id: String(booking.customer_id),
        },
      },
      success_url: `${frontendUrl}/dashboard/bookings?payment=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${frontendUrl}/dashboard/bookings?payment=cancelled&booking_id=${booking._id}`,
    },
    // Stable idempotency key per checkout attempt for safe retries.
    { idempotencyKey: `checkout-${String(payment._id)}-v${attempt}` }
  );

  await Payment.updateOne(
    { _id: payment._id, payment_status: 'pending' },
    {
      $set: {
        stripe_session_id: session.id,
        provider_reference: session.id,
        checkout_attempt: attempt,
        failure_reason: null,
      },
    }
  );

  res.json({
    sessionId: session.id,
    url: session.url,
    payment_id: String(payment._id),
    booking_id: String(booking._id),
    amount_pence: amount,
    currency: booking.currency || 'GBP',
  });
}

router.post('/checkout', requireAuth, asyncHandler(createCheckout));
// Backwards-compatible alias
router.post('/create-checkout-session', requireAuth, asyncHandler(createCheckout));

/** Verify a Checkout Session directly with Stripe before confirming the booking. */
router.post(
  '/verify',
  requireAuth,
  asyncHandler(async (req, res) => {
    const sessionId = req.body?.session_id ?? req.query?.session_id;
    if (typeof sessionId !== 'string' || !/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId)) {
      return res.status(400).json({ message: 'A valid Stripe session_id is required' });
    }

    const stripe = getStripe();
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    const bookingId = session.metadata?.booking_id || session.client_reference_id;
    if (!bookingId || !Types.ObjectId.isValid(bookingId)) {
      return res.status(400).json({ message: 'Checkout session is not linked to a booking' });
    }

    const payment = await Payment.findOne({ booking_id: bookingId, customer_id: req.user!.id });
    if (!payment) return res.status(404).json({ message: 'Payment not found' });

    if (session.payment_status !== 'paid') {
      if (session.status === 'expired') {
        await markPaymentFailed({ bookingId, sessionId: session.id, reason: 'Checkout session expired' });
      }
      return res.json({
        paid: false,
        status: session.status,
        payment_status: String(payment.payment_status),
      });
    }

    const result = await fulfillPaidPayment({
      sessionId: session.id,
      paymentIntentId:
        typeof session.payment_intent === 'string'
          ? session.payment_intent
          : (session.payment_intent?.id ?? null),
      bookingId,
      paymentId: String(payment._id),
      amountPence: session.amount_total,
      currency: session.currency,
      expectedCustomerId: req.user!.id,
    });

    if (!result.fulfilled && !['already_recorded'].includes(result.reason || '')) {
      return res.status(400).json({ message: `Payment verification failed (${result.reason})` });
    }

    const finalBooking = result.booking ?? (await Booking.findById(payment.booking_id));
    const finalPayment = result.payment ?? (await Payment.findById(payment._id));
    res.json({ paid: true, booking: finalBooking?.toJSON?.() ?? finalBooking, payment: finalPayment?.toJSON?.() ?? finalPayment });
  })
);

/** Current payment state for a booking (used for status polling / resume). */
router.get(
  '/booking/:bookingId',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!Types.ObjectId.isValid(req.params.bookingId)) {
      return res.status(400).json({ message: 'Invalid booking_id' });
    }
    const booking = await Booking.findOne({ _id: req.params.bookingId, customer_id: req.user!.id });
    if (!booking) return res.status(404).json({ message: 'Booking not found' });
    const payment = await Payment.findOne({ booking_id: booking._id });
    res.json({ booking: booking.toJSON(), payment: payment?.toJSON() ?? null });
  })
);

export default router;
