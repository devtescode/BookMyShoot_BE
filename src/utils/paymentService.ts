import { Booking } from '../models/Booking';
import { Payment } from '../models/Payment';
import { Notification } from '../models/Notification';
import { AdminNotification } from '../models/AdminNotification';
import { SpecialRequest } from '../models/SpecialRequest';
import { getStripe } from '../config/stripe';
import { emitToAdmins, emitToCustomer } from '../socket';

export const UNPAYABLE_BOOKING_STATUSES = ['cancelled', 'rejected', 'refunded'];
export const UNPAYABLE_SPECIAL_REQUEST_STATUSES = ['declined', 'rejected', 'cancelled', 'closed'];

export interface FulfillPaymentInput {
  sessionId?: string | null;
  paymentIntentId?: string | null;
  bookingId?: string | null;
  specialRequestId?: string | null;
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
  reason?:
    | 'not_found'
    | 'ownership_mismatch'
    | 'amount_mismatch'
    | 'currency_mismatch'
    | 'already_recorded'
    | 'booking_unpayable'
    | 'special_request_unpayable';
  payment?: any;
  booking?: any;
  specialRequest?: any;
}

/**
 * Idempotently mark a payment as successful and confirm the linked booking/special request.
 * Every check uses authoritative DB values; Stripe-supplied amounts are cross-checked.
 */
export async function fulfillPaidPayment(input: FulfillPaymentInput): Promise<FulfillPaymentResult> {
  const or: Record<string, unknown>[] = [];
  if (input.paymentId) or.push({ _id: input.paymentId });
  if (input.bookingId) or.push({ booking_id: input.bookingId });
  if (input.specialRequestId) or.push({ special_request_id: input.specialRequestId });
  if (input.sessionId) or.push({ stripe_session_id: input.sessionId });
  if (input.paymentIntentId) or.push({ stripe_payment_intent: input.paymentIntentId });
  if (or.length === 0) return { fulfilled: false, reason: 'not_found' };

  const payment = await Payment.findOne({ $or: or });
  if (!payment) return { fulfilled: false, reason: 'not_found' };

  if (input.expectedCustomerId && String(payment.customer_id) !== String(input.expectedCustomerId)) {
    return { fulfilled: false, reason: 'ownership_mismatch' };
  }

  const isSpecialRequest =
    String((payment as any).payment_type || '') === 'special_request' || Boolean((payment as any).special_request_id);

  if (isSpecialRequest) {
    return fulfillSpecialRequestPayment(payment, input);
  }

  return fulfillBookingPayment(payment, input);
}

async function fulfillBookingPayment(payment: any, input: FulfillPaymentInput): Promise<FulfillPaymentResult> {
  const booking = await Booking.findById(payment.booking_id).populate('packages');
  if (!booking) return { fulfilled: false, reason: 'not_found' };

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

async function fulfillSpecialRequestPayment(payment: any, input: FulfillPaymentInput): Promise<FulfillPaymentResult> {
  const sr = await SpecialRequest.findById(payment.special_request_id).populate('customers');
  if (!sr) return { fulfilled: false, reason: 'not_found' };

  const expectedAmount = Number((sr as any).quoted_price_pence ?? payment.amount_pence);
  if (!Number.isInteger(expectedAmount) || expectedAmount <= 0) {
    return { fulfilled: false, reason: 'amount_mismatch' };
  }
  if (Number(payment.amount_pence) !== expectedAmount) {
    console.error('Special request payment amount mismatch', { paymentId: payment.id, specialRequestId: String(sr._id) });
    return { fulfilled: false, reason: 'amount_mismatch' };
  }
  if (input.amountPence != null && Number(input.amountPence) !== expectedAmount) {
    console.error('Stripe amount does not match special request', {
      paymentId: payment.id,
      stripeAmount: input.amountPence,
      expectedAmount,
    });
    return { fulfilled: false, reason: 'amount_mismatch' };
  }
  const expectedCurrency = String((sr as any).currency || payment.currency || 'GBP').toLowerCase();
  if (input.currency && String(input.currency).toLowerCase() !== expectedCurrency) {
    return { fulfilled: false, reason: 'currency_mismatch' };
  }

  const settledPayment = await Payment.findOneAndUpdate(
    { _id: payment._id, payment_status: { $nin: ['successful', 'refunded'] } },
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
    if (existingPayment?.payment_status === 'successful') {
      // Self-heal request/payment state if a previous confirmation was interrupted.
      const current = await SpecialRequest.findById(payment.special_request_id);
      if (current && UNPAYABLE_SPECIAL_REQUEST_STATUSES.includes(String((current as any).status))) {
        await autoRefundSettledSpecialRequestPayment(existingPayment, current);
      } else if (current && String((current as any).payment_status) !== 'paid') {
        await SpecialRequest.updateOne(
          { _id: current._id, status: { $nin: UNPAYABLE_SPECIAL_REQUEST_STATUSES } },
          {
            $set: {
              payment_status: 'paid',
              status: 'paid',
              paid_at: existingPayment.paid_at || new Date(),
              paid_amount_pence: Number(existingPayment.amount_pence),
              stripe_session_id: existingPayment.stripe_session_id || (current as any).stripe_session_id || null,
              stripe_payment_intent: existingPayment.stripe_payment_intent || (current as any).stripe_payment_intent || null,
              payment_id: existingPayment._id,
            },
          }
        );
      }
      return {
        fulfilled: false,
        reason: 'already_recorded',
        payment: await Payment.findById(payment._id),
        specialRequest: await SpecialRequest.findById(payment.special_request_id).populate('customers'),
      };
    }
    return { fulfilled: false, reason: 'already_recorded', payment: existingPayment, specialRequest: sr };
  }

  const current = await SpecialRequest.findById(payment.special_request_id).populate('customers');
  if (!current) return { fulfilled: false, reason: 'not_found', payment: settledPayment };

  if (UNPAYABLE_SPECIAL_REQUEST_STATUSES.includes(String((current as any).status))) {
    await autoRefundSettledSpecialRequestPayment(settledPayment, current);
    return {
      fulfilled: false,
      reason: 'special_request_unpayable',
      payment: await Payment.findById(settledPayment._id),
      specialRequest: await SpecialRequest.findById(current._id).populate('customers'),
    };
  }

  const paidAt = new Date();
  const confirmedRequest = await SpecialRequest.findOneAndUpdate(
    { _id: current._id, status: { $nin: UNPAYABLE_SPECIAL_REQUEST_STATUSES } },
    {
      $set: {
        payment_status: 'paid',
        status: 'paid',
        paid_at: paidAt,
        paid_amount_pence: Number(settledPayment.amount_pence),
        stripe_session_id: settledPayment.stripe_session_id || (current as any).stripe_session_id || null,
        stripe_payment_intent: settledPayment.stripe_payment_intent || (current as any).stripe_payment_intent || null,
        payment_id: settledPayment._id,
      },
    },
    { new: true }
  ).populate('customers');

  if (!confirmedRequest) {
    await autoRefundSettledSpecialRequestPayment(settledPayment, current);
    return {
      fulfilled: false,
      reason: 'special_request_unpayable',
      payment: await Payment.findById(settledPayment._id),
      specialRequest: await SpecialRequest.findById(current._id).populate('customers'),
    };
  }

  const customerName =
    `${(confirmedRequest as any).customers?.first_name || ''} ${(confirmedRequest as any).customers?.last_name || ''}`.trim() ||
    'A customer';
  const amountLabel = `£${(Number(settledPayment.amount_pence) / 100).toFixed(2)}`;
  const reference = settledPayment.stripe_payment_intent || settledPayment.stripe_session_id || String(settledPayment._id);
  const requestId = String(confirmedRequest._id);

  await Notification.create({
    customer_id: String(payment.customer_id),
    title: 'Payment successful — special request confirmed',
    body: `Your payment of ${amountLabel} for your special request (${(confirmedRequest as any).shoot_type}) was received.`,
    type: 'success',
    is_read: false,
    link: '/dashboard/special-request',
    metadata: { kind: 'special_request_payment', special_request_id: requestId, payment_id: String(settledPayment._id) },
  } as any);
  emitToCustomer(String(payment.customer_id), 'customer:notifications:changed', { type: 'created' });

  await AdminNotification.create({
    title: 'Special Request Payment Received',
    body: `${customerName} paid ${amountLabel} for special request ${requestId} (${(confirmedRequest as any).shoot_type}). Ref: ${reference}.`,
    type: 'success',
    is_read: false,
    link: `/admin/dashboard/special-requests?request=${requestId}`,
    metadata: {
      kind: 'special_request_payment',
      payment_type: 'special_request',
      special_request_id: requestId,
      payment_id: String(settledPayment._id),
      customer_id: String(payment.customer_id),
      customer_name: customerName,
      shoot_type: (confirmedRequest as any).shoot_type,
      amount_pence: Number(settledPayment.amount_pence),
      currency: String(settledPayment.currency || 'GBP'),
      payment_reference: reference,
      paid_at: paidAt.toISOString(),
    },
  } as any);
  emitToAdmins('admin:notifications:changed', { type: 'created' });

  return { fulfilled: true, payment: settledPayment, specialRequest: confirmedRequest };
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
      // Keep booking state consistent when auto-refunding.
      if (settledPayment.booking_id) {
        await Booking.updateOne(
          { _id: settledPayment.booking_id },
          { $set: { payment_status: 'refunded', booking_status: 'refunded' } }
        );
      }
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

async function autoRefundSettledSpecialRequestPayment(settledPayment: any, request: any): Promise<void> {
  const intent =
    settledPayment.stripe_payment_intent ||
    (String(settledPayment.provider_reference || '').startsWith('pi_')
      ? String(settledPayment.provider_reference)
      : null);
  if (intent) {
    try {
      await refundStripePayment(settledPayment);
      await Payment.updateOne(
        { _id: settledPayment._id, payment_status: 'successful' },
        { $set: { payment_status: 'refunded', refunded_at: new Date() } }
      );
      await SpecialRequest.updateOne(
        { _id: request._id },
        { $set: { payment_status: 'refunded' } }
      );
    } catch (err) {
      console.error('Automatic refund after special request became unpayable failed:', err);
      await Payment.updateOne(
        { _id: settledPayment._id },
        { $set: { failure_reason: 'Paid after special request became unpayable; automatic Stripe refund failed and needs manual review' } }
      );
    }
  } else {
    console.error('Late successful special request payment has no PaymentIntent; manual refund required', {
      paymentId: String(settledPayment._id),
    });
    await Payment.updateOne(
      { _id: settledPayment._id },
      { $set: { failure_reason: 'Paid after special request became unpayable; no PaymentIntent available for automatic refund' } }
    );
  }
}

export async function markPaymentFailed(input: {
  bookingId?: string | null;
  specialRequestId?: string | null;
  sessionId?: string | null;
  paymentIntentId?: string | null;
  reason?: string;
}): Promise<void> {
  const or: Record<string, unknown>[] = [];
  if (input.bookingId) or.push({ booking_id: input.bookingId });
  if (input.specialRequestId) or.push({ special_request_id: input.specialRequestId });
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

  if ((payment as any).special_request_id) {
    await SpecialRequest.updateOne(
      {
        _id: (payment as any).special_request_id,
        payment_status: { $ne: 'paid' },
        status: { $in: ['awaiting_payment', 'accepted', 'quoted'] },
      },
      { $set: { payment_status: 'failed' } }
    );
    return;
  }

  if (payment.booking_id) {
    await Booking.updateOne(
      { _id: payment.booking_id, payment_status: { $ne: 'paid' }, booking_status: { $nin: UNPAYABLE_BOOKING_STATUSES } },
      { $set: { booking_status: 'awaiting_payment', payment_status: 'unpaid' } }
    );
  }
}

/**
 * Issue a real Stripe refund for a successful payment (idempotent).
 * Throws if Stripe cannot refund so callers never record a false DB-only refund.
 */
export async function refundStripePayment(payment: any): Promise<void> {
  if (payment.payment_status !== 'successful') return;
  const intent =
    payment.stripe_payment_intent ||
    (String(payment.provider_reference || '').startsWith('pi_') ? payment.provider_reference : null);
  if (!intent) {
    throw new Error(`No Stripe PaymentIntent available to refund payment ${payment.id}`);
  }
  await getStripe().refunds.create(
    { payment_intent: intent },
    { idempotencyKey: `refund-${String(payment._id)}` }
  );
}
