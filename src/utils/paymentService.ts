import { Booking } from '../models/Booking';
import { Payment } from '../models/Payment';
import { Notification } from '../models/Notification';
import { getStripe } from '../config/stripe';

export const UNPAYABLE_BOOKING_STATUSES = ['cancelled', 'rejected', 'refunded'];

export interface FulfillPaymentInput {
  sessionId?: string | null;
  paymentIntentId?: string | null;
  bookingId?: string | null;
  paymentId?: string | null;
  /** Verified amount from Stripe, in minor units. */
  amountPence?: number | null;
  /** Verified currency from Stripe (e.g. 'gbp'). */
  currency?: string | null;
  /** When called from an authenticated endpoint, the caller's customer id. */
  expectedCustomerId?: string | null;
}

export interface FulfillPaymentResult {
  fulfilled: boolean;
  reason?: 'not_found' | 'ownership_mismatch' | 'amount_mismatch' | 'currency_mismatch' | 'already_recorded' | 'booking_unpayable';
  payment?: any;
  booking?: any;
}

/**
 * Idempotently mark a payment as successful and confirm the linked booking.
 * Every check uses authoritative DB values; Stripe-supplied amounts are cross-checked.
 */
export async function fulfillPaidPayment(input: FulfillPaymentInput): Promise<FulfillPaymentResult> {
  const or: Record<string, unknown>[] = [];
  if (input.paymentId) or.push({ _id: input.paymentId });
  if (input.bookingId) or.push({ booking_id: input.bookingId });
  if (input.sessionId) or.push({ stripe_session_id: input.sessionId });
  if (input.paymentIntentId) or.push({ stripe_payment_intent: input.paymentIntentId });
  if (or.length === 0) return { fulfilled: false, reason: 'not_found' };

  const payment = await Payment.findOne({ $or: or });
  if (!payment) return { fulfilled: false, reason: 'not_found' };

  const booking = await Booking.findById(payment.booking_id);
  if (!booking) return { fulfilled: false, reason: 'not_found' };

  if (input.expectedCustomerId && String(payment.customer_id) !== String(input.expectedCustomerId)) {
    return { fulfilled: false, reason: 'ownership_mismatch' };
  }

  const expectedAmount = Number(booking.amount_pence);
  if (Number(payment.amount_pence) !== expectedAmount) {
    console.error('Payment/booking amount mismatch', { paymentId: payment.id, bookingId: booking.id });
    return { fulfilled: false, reason: 'amount_mismatch' };
  }
  if (input.amountPence != null && Number(input.amountPence) !== expectedAmount) {
    console.error('Stripe amount does not match booking', {
      paymentId: payment.id,
      stripeAmount: input.amountPence,
      expectedAmount,
    });
    return { fulfilled: false, reason: 'amount_mismatch' };
  }
  if (
    input.currency &&
    String(input.currency).toLowerCase() !== String(booking.currency || 'GBP').toLowerCase()
  ) {
    return { fulfilled: false, reason: 'currency_mismatch' };
  }

  // Atomic guard: only one concurrent webhook / verify call can transition pending/failed -> successful.
  const settledPayment = await Payment.findOneAndUpdate(
    {
      _id: payment._id,
      payment_status: { $nin: ['successful', 'refunded'] },
    },
    {
      $set: {
        payment_status: 'successful',
        provider: 'stripe',
        provider_reference: input.paymentIntentId || input.sessionId || payment.provider_reference,
        stripe_session_id: input.sessionId || payment.stripe_session_id,
        stripe_payment_intent: input.paymentIntentId || payment.stripe_payment_intent,
        paid_at: new Date(),
        failure_reason: null,
      },
    },
    { new: true }
  );

  if (!settledPayment) {
    const existingPayment = await Payment.findById(payment._id);
    // Self-heal: if payment was settled but booking confirmation/notification was interrupted.
    if (existingPayment?.payment_status === 'successful') {
      const existingBooking = await Booking.findById(payment.booking_id).populate('packages');
      if (existingBooking && UNPAYABLE_BOOKING_STATUSES.includes(String(existingBooking.booking_status))) {
        await autoRefundSettledPayment(existingPayment);
      } else if (existingBooking && String(existingBooking.payment_status) !== 'paid') {
        await Booking.updateOne(
          { _id: existingBooking._id, booking_status: { $nin: UNPAYABLE_BOOKING_STATUSES } },
          { $set: { booking_status: 'confirmed', payment_status: 'paid' } }
        );
      }
      return {
        fulfilled: false,
        reason: 'already_recorded',
        payment: await Payment.findById(payment._id),
        booking: await Booking.findById(payment.booking_id).populate('packages'),
      };
    }
    return {
      fulfilled: false,
      reason: 'already_recorded',
      payment: existingPayment,
      booking: await Booking.findById(booking._id),
    };
  }

  // Re-read booking after settling payment to avoid a race with cancellation.
  const currentBooking = await Booking.findById(payment.booking_id);
  if (!currentBooking) {
    return { fulfilled: false, reason: 'not_found', payment: settledPayment };
  }

  // If the booking became unpayable while checkout was in flight, auto-refund instead of confirming.
  if (UNPAYABLE_BOOKING_STATUSES.includes(String(currentBooking.booking_status))) {
    await autoRefundSettledPayment(settledPayment);
    return {
      fulfilled: false,
      reason: 'booking_unpayable',
      payment: await Payment.findById(settledPayment._id),
      booking: await Booking.findById(currentBooking._id),
    };
  }

  const confirmedBooking = await Booking.findOneAndUpdate(
    { _id: currentBooking._id, booking_status: { $nin: UNPAYABLE_BOOKING_STATUSES } },
    { $set: { booking_status: 'confirmed', payment_status: 'paid' } },
    { new: true }
  ).populate('packages');

  if (!confirmedBooking) {
    // Booking became unpayable between re-read and confirm; refund the settled payment too.
    await autoRefundSettledPayment(settledPayment);
    return {
      fulfilled: false,
      reason: 'booking_unpayable',
      payment: await Payment.findById(settledPayment._id),
      booking: await Booking.findById(currentBooking._id),
    };
  }

  await Notification.create({
    customer_id: String(payment.customer_id),
    title: 'Payment received — booking confirmed',
    body: `Your payment for booking ${currentBooking.booking_reference} was received. Your photoshoot is confirmed.`,
    type: 'success',
    is_read: false,
    link: '/dashboard/bookings',
  });

  return { fulfilled: true, payment: settledPayment, booking: confirmedBooking };
}

/** Auto-refund a payment settled for a booking that became unpayable (idempotent). */
async function autoRefundSettledPayment(settledPayment: any): Promise<void> {
  const intent =
    settledPayment.stripe_payment_intent ||
    (String(settledPayment.provider_reference || '').startsWith('pi_')
      ? String(settledPayment.provider_reference)
      : null);
  if (intent) {
    try {
      // Same idempotency key as manual/customer refunds prevents double refunds.
      await refundStripePayment(settledPayment);
      await Payment.updateOne(
        { _id: settledPayment._id, payment_status: 'successful' },
        { $set: { payment_status: 'refunded', refunded_at: new Date() } }
      );
    } catch (err) {
      // Never mark refunded unless Stripe actually refunded. Leave as successful for manual resolution.
      console.error('Automatic refund after late payment failed:', err);
      await Payment.updateOne(
        { _id: settledPayment._id },
        { $set: { failure_reason: 'Paid after booking became unpayable; automatic Stripe refund failed and needs manual review' } }
      );
    }
  } else {
    console.error('Late successful payment has no PaymentIntent; manual refund required', {
      paymentId: String(settledPayment._id),
    });
    await Payment.updateOne(
      { _id: settledPayment._id },
      { $set: { failure_reason: 'Paid after booking became unpayable; no PaymentIntent available for automatic refund' } }
    );
  }
}

export async function markPaymentFailed(input: {
  bookingId?: string | null;
  sessionId?: string | null;
  paymentIntentId?: string | null;
  reason?: string;
}): Promise<void> {
  const or: Record<string, unknown>[] = [];
  if (input.bookingId) or.push({ booking_id: input.bookingId });
  if (input.sessionId) or.push({ stripe_session_id: input.sessionId });
  if (input.paymentIntentId) or.push({ stripe_payment_intent: input.paymentIntentId });
  if (or.length === 0) return;

  // Never overwrite a successful or refunded payment.
  const payment = await Payment.findOneAndUpdate(
    { $or: or, payment_status: { $nin: ['successful', 'refunded'] } },
    {
      $set: {
        payment_status: 'failed',
        failure_reason: input.reason ?? 'Payment was not completed',
        stripe_session_id: null,
        // Keep checkout_attempt monotonically increasing so retries use a fresh
        // Stripe idempotency key instead of replaying an expired session.
      },
    },
    { new: true }
  );
  if (!payment) return;

  await Booking.updateOne(
    { _id: payment.booking_id, payment_status: { $ne: 'paid' }, booking_status: { $nin: UNPAYABLE_BOOKING_STATUSES } },
    { $set: { booking_status: 'awaiting_payment', payment_status: 'unpaid' } }
  );
}

/**
 * Issue a real Stripe refund for a successful payment (idempotent).
 * Throws if Stripe cannot refund so callers never record a false DB-only refund.
 */
export async function refundStripePayment(payment: any): Promise<void> {
  if (payment.payment_status !== 'successful') return;
  const intent = payment.stripe_payment_intent || (String(payment.provider_reference || '').startsWith('pi_') ? payment.provider_reference : null);
  if (!intent) {
    throw new Error(`No Stripe PaymentIntent available to refund payment ${payment.id}`);
  }
  await getStripe().refunds.create(
    { payment_intent: intent },
    { idempotencyKey: `refund-${String(payment._id)}` }
  );
}
