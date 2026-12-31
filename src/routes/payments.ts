import { Router } from 'express';
import type Stripe from 'stripe';
import { Types } from 'mongoose';
import { Booking } from '../models/Booking';
import { Payment } from '../models/Payment';
import { SpecialRequest } from '../models/SpecialRequest';
import { Customer } from '../models/Customer';
import { asyncHandler } from '../utils/asyncHandler';
import { requireAuth } from '../middleware/auth';
import { CHECKOUT_LOCALE, getFrontendUrl, getStripe, STRIPE_CURRENCY } from '../config/stripe';
import { fulfillPaidPayment, markPaymentFailed, UNPAYABLE_BOOKING_STATUSES, UNPAYABLE_SPECIAL_REQUEST_STATUSES } from '../utils/paymentService';

const router = Router();

/**
 * Bank transfers on Stripe Checkout require an existing Stripe Customer on the session.
 * Create/reuse one server-side with a stable idempotency key so concurrent checkouts never
 * create duplicate Stripe Customers.
 */
async function getOrCreateStripeCustomer(stripe: Stripe, customer: any): Promise<string | null> {
  // Only an explicitly customer-selected billing country is ever sent to Stripe.
  // We never fabricate a UK street/city/postcode or assign GB to international customers.
  const billingCountry =
    typeof customer?.billing_country === 'string' && /^[A-Z]{2}$/.test(customer.billing_country)
      ? customer.billing_country
      : null;

  if (customer?.stripe_customer_id) {
    if (billingCountry) {
      try {
        const existing = await stripe.customers.retrieve(String(customer.stripe_customer_id));
        if (!existing.deleted && existing.address?.country !== billingCountry) {
          // Keep any real address fields already on the Customer; drop nulls for Stripe's API.
          const realAddress = existing.address
            ? Object.fromEntries(
                Object.entries(existing.address).filter(([, v]) => typeof v === 'string' && v.length > 0)
              )
            : {};
          await stripe.customers.update(existing.id, {
            address: { ...realAddress, country: billingCountry },
          });
        }
      } catch (err) {
        console.warn('Could not sync customer billing country to Stripe:', err);
      }
    }
    return String(customer.stripe_customer_id);
  }
  try {
    const sc = await stripe.customers.create(
      {
        email: customer?.email || undefined,
        name: [customer?.first_name, customer?.last_name].filter(Boolean).join(' ').trim() || undefined,
        ...(billingCountry ? { address: { country: billingCountry } } : {}),
        metadata: { customer_id: String(customer?._id) },
      },
      { idempotencyKey: `bms-customer-${String(customer?._id)}` }
    );
    await Customer.updateOne(
      { _id: customer._id, stripe_customer_id: null },
      { $set: { stripe_customer_id: sc.id } }
    );
    return sc.id;
  } catch (err) {
    console.error('Could not create Stripe customer for bank transfer:', err);
    return null;
  }
}

/** Return only safe, customer-facing Stripe bank transfer instruction fields. */
function pickBankTransferInstructions(instructions: any) {
  return {
    type: instructions.type ?? null,
    reference: instructions.reference ?? null,
    amount_remaining: instructions.amount_remaining ?? null,
    currency: instructions.currency ?? null,
    financial_addresses: instructions.financial_addresses ?? [],
    hosted_instructions_url: instructions.hosted_instructions_url ?? null,
  };
}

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

  // Acquire a short-lived per-payment lock so concurrent requests cannot create
  // two separate Stripe Checkout Sessions for the same booking.
  const locked = await Payment.findOneAndUpdate(
    {
      _id: payment._id,
      payment_status: { $nin: ['successful', 'refunded'] },
      $or: [{ checkout_lock_expires_at: null }, { checkout_lock_expires_at: { $lt: Date.now() } }],
    },
    { $set: { checkout_lock_expires_at: Date.now() + 20_000 } },
    { new: true }
  );
  if (!locked) {
    // Another request is creating the session: wait briefly and reuse its result.
    for (let i = 0; i < 16; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const latest: any = await Payment.findById(payment._id);
      if (latest?.stripe_session_id) {
        try {
          const existing = await stripe.checkout.sessions.retrieve(latest.stripe_session_id);
          if (existing.status === 'open' && existing.url) {
            return res.json({
              sessionId: existing.id,
              url: existing.url,
              payment_id: String(payment._id),
              booking_id: String(booking._id),
              amount_pence: booking.amount_pence,
              currency: booking.currency || 'GBP',
            });
          }
        } catch {}
      }
      if (latest && !latest.checkout_lock_expires_at) break;
    }
    return res.status(409).json({ message: 'Checkout is already being started; please retry' });
  }

  try {
  // Amount and currency come exclusively from the DB (derived from the package price).
  const amount = Number(booking.amount_pence);
  if (!Number.isInteger(amount) || amount < 100 || amount > 99_999_999) {
    return res.status(400).json({ message: 'Invalid payment amount' });
  }
  const currency = String(booking.currency || 'GBP').toLowerCase();
  if (currency !== STRIPE_CURRENCY) {
    return res.status(400).json({ message: 'Unsupported payment currency' });
  }

  // Re-check booking status and atomically reserve a unique checkout attempt
  // so concurrent requests share one Stripe idempotency key and one live session.
  const currentBooking = await Booking.findById(booking._id);
  if (
    !currentBooking ||
    UNPAYABLE_BOOKING_STATUSES.includes(String(currentBooking.booking_status)) ||
    currentBooking.booking_status === 'completed'
  ) {
    return res.status(400).json({ message: 'This booking can no longer be paid for' });
  }
  const reservedPayment = await Payment.findOneAndUpdate(
    { _id: payment._id, payment_status: { $nin: ['successful', 'refunded'] } },
    { $inc: { checkout_attempt: 1 }, $set: { payment_status: 'pending' } },
    { new: true }
  );
  if (!reservedPayment) {
    return res.status(409).json({ message: 'This payment has already been settled' });
  }
  const attempt = Number(reservedPayment.checkout_attempt);

  const customer = await Customer.findById(req.user!.id);
  const frontendUrl = getFrontendUrl();
  const packageName = (booking as any).packages?.name || 'Photoshoot booking';

  const stripeCustomerId = await getOrCreateStripeCustomer(stripe, customer);

  // Existing card checkout params preserved; billing info configuration added below.
  const cardParams: any = {
    mode: 'payment',
    // Always show the billing country selector: UK customers get United Kingdom (via
    // their chosen billing country or Stripe's location), international customers can
    // select their actual country. No hardcoded/false UK address is ever assigned.
    billing_address_collection: 'required',
    // UK English presentation (Â£ / UK address conventions), without forcing GB.
    locale: CHECKOUT_LOCALE,
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency,
          unit_amount: amount,
          product_data: {
            name: `${packageName} â€” BookMyShoot`,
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
  };

  let session;
  if (stripeCustomerId) {
    // Add UK Bank Transfer (Stripe customer_balance / gb_bank_transfer) alongside card.
    // Stripe API 2026-09-30+ uses allowed_payment_method_types instead of payment_method_types.
    const bankParams: any = {
      ...cardParams,
      customer: stripeCustomerId,
      customer_email: undefined,
      // Save the real billing address the customer enters so future checkouts prefill it.
      customer_update: { address: 'auto' },
      allowed_payment_method_types: ['card', 'customer_balance'],
      payment_method_options: {
        customer_balance: {
          funding_type: 'bank_transfer',
          bank_transfer: { type: 'gb_bank_transfer' },
        },
      },
    };
    try {
      session = await stripe.checkout.sessions.create(bankParams, {
        // Stable idempotency key per checkout attempt for safe retries.
        idempotencyKey: `checkout-${String(payment._id)}-v${attempt}`,
      });
    } catch (err: any) {
      // Safety fallback: never break existing card payments if bank transfer is unavailable.
      console.warn('UK bank transfer unavailable for this Stripe account/config; falling back to card-only checkout.', err?.raw?.message || err?.message || err);
    }
  }

  if (!session) {
    try {
      const fallbackParams: any = stripeCustomerId
        ? { ...cardParams, customer: stripeCustomerId, customer_email: undefined, customer_update: { address: 'auto' } }
        : cardParams;
      session = await stripe.checkout.sessions.create(fallbackParams, {
        idempotencyKey: `checkout-${String(payment._id)}-v${attempt}-card`,
      });
    } catch (err: any) {
      const msg = String(err?.raw?.message || err?.message || '');
      console.error('Stripe checkout session creation failed:', err);
      return res.status(502).json({ message: `Could not start secure payment: ${msg || 'Stripe could not start checkout'}` });
    }
  }

  const saved = await Payment.updateOne(
    {
      _id: payment._id,
      checkout_attempt: attempt,
      payment_status: { $nin: ['successful', 'refunded'] },
    },
    {
      $set: {
        payment_status: 'pending',
        stripe_session_id: session.id,
        provider_reference: session.id,
        failure_reason: null,
      },
    }
  );
  if (!saved.matchedCount) {
    // Payment settled or changed while checkout was being created: expire the unused session.
    try {
      await stripe.checkout.sessions.expire(session.id);
    } catch {}
    return res.status(409).json({ message: 'Payment state changed; please refresh' });
  }

  res.json({
    sessionId: session.id,
    url: session.url,
    payment_id: String(payment._id),
    booking_id: String(booking._id),
    amount_pence: amount,
    currency: booking.currency || 'GBP',
  });
  } finally {
    await Payment.updateOne({ _id: payment._id }, { $set: { checkout_lock_expires_at: null } });
  }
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
    let session;
    try {
      session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['payment_intent'] });
    } catch (err: any) {
      if (err?.statusCode === 404 || err?.code === 'resource_missing') {
        return res.status(400).json({ message: 'Stripe checkout session was not found' });
      }
      throw err;
    }

    const bookingId = session.metadata?.booking_id || session.client_reference_id || null;
    const specialRequestId = session.metadata?.special_request_id || null;
    const isSpecialRequest = String(session.metadata?.payment_type || '') === 'special_request' || Boolean(specialRequestId && !bookingId);

    if (!isSpecialRequest) {
      if (!bookingId || !Types.ObjectId.isValid(bookingId)) {
        return res.status(400).json({ message: 'Checkout session is not linked to a booking' });
      }

      const payment = await Payment.findOne({ booking_id: bookingId, customer_id: req.user!.id });
      if (!payment) return res.status(404).json({ message: 'Payment not found' });
      if (payment.stripe_session_id && payment.stripe_session_id !== session.id) {
        return res.status(409).json({ message: 'This session is not the active checkout for the booking', paid: false });
      }
      if (payment.payment_status === 'refunded') {
        return res.status(409).json({ message: 'This payment has been refunded', paid: false, reason: 'refunded' });
      }

      // A signed Stripe webhook may already have fulfilled this payment.
      if (payment.payment_status === 'successful') {
        const bookingDoc = await Booking.findById(payment.booking_id);
        return res.json({ paid: true, booking: bookingDoc?.toJSON?.() ?? bookingDoc, payment: payment.toJSON() });
      }

      if (session.payment_status !== 'paid') {
        if (session.status === 'expired') {
          await markPaymentFailed({ bookingId, sessionId: session.id, reason: 'Checkout session expired' });
        }
        // UK Bank Transfer is asynchronous: Checkout completes with payment_status 'unpaid'
        // and the PaymentIntent carries Stripe's bank details and payment reference.
        const intent: any = typeof session.payment_intent === 'object' ? session.payment_intent : null;
        const bankInstructions = intent?.next_action?.display_bank_transfer_instructions
          ? pickBankTransferInstructions(intent.next_action.display_bank_transfer_instructions)
          : null;
        if (bankInstructions) {
          await Payment.updateOne(
            { _id: payment._id, payment_status: 'pending' },
            { $set: { method: 'uk_bank_transfer', ...(intent?.id ? { stripe_payment_intent: intent.id } : {}) } }
          );
        }
        return res.json({
          paid: false,
          status: session.status,
          payment_status: String(payment.payment_status),
          bank_transfer_pending: Boolean(bankInstructions),
          booking_reference: (await Booking.findById(bookingId).lean())?.booking_reference ?? null,
          payment_id: String(payment._id),
          bank_transfer_instructions: bankInstructions,
        });
      }

      const result = await fulfillPaidPayment({
        sessionId: session.id,
        paymentIntentId:
          typeof session.payment_intent === 'string' ? session.payment_intent : (session.payment_intent?.id ?? null),
        bookingId,
        paymentId: String(payment._id),
        amountPence: session.amount_total,
        currency: session.currency,
        expectedCustomerId: req.user!.id,
      });

      const finalBooking = result.booking ?? (await Booking.findById(payment.booking_id));
      const finalPayment = result.payment ?? (await Payment.findById(payment._id));
      const safeBooking = finalBooking?.toJSON?.() ?? finalBooking;
      if (safeBooking && typeof safeBooking === 'object') delete (safeBooking as any).internal_notes;

      if (!result.fulfilled && !['already_recorded'].includes(result.reason || '')) {
        return res.status(409).json({
          paid: false,
          reason: result.reason,
          message:
            result.reason === 'booking_unpayable'
              ? 'This booking is no longer payable. If you were charged, a refund will be issued automatically.'
              : `Payment verification failed (${result.reason})`,
          booking: safeBooking,
          payment: finalPayment?.toJSON?.() ?? finalPayment,
        });
      }

      return res.json({ paid: true, booking: safeBooking, payment: finalPayment?.toJSON?.() ?? finalPayment });
    }

    // Special request payment verification.
    if (!specialRequestId || !Types.ObjectId.isValid(specialRequestId)) {
      return res.status(400).json({ message: 'Checkout session is not linked to a special request' });
    }

    const payment = await Payment.findOne({ special_request_id: specialRequestId, customer_id: req.user!.id });
    if (!payment) return res.status(404).json({ message: 'Payment not found' });
    if (payment.stripe_session_id && payment.stripe_session_id !== session.id) {
      return res.status(409).json({ message: 'This session is not the active checkout for the special request', paid: false });
    }
    if (payment.payment_status === 'refunded') {
      return res.status(409).json({ message: 'This payment has been refunded', paid: false, reason: 'refunded' });
    }
    if (payment.payment_status === 'successful') {
      const sr = await SpecialRequest.findById(payment.special_request_id).populate('customers');
      return res.json({ paid: true, special_request: sr?.toJSON?.() ?? sr, payment: payment.toJSON() });
    }

    if (session.payment_status !== 'paid') {
      if (session.status === 'expired') {
        await markPaymentFailed({ specialRequestId, sessionId: session.id, reason: 'Checkout session expired' });
      }
      const intent: any = typeof session.payment_intent === 'object' ? session.payment_intent : null;
      const bankInstructions = intent?.next_action?.display_bank_transfer_instructions
        ? pickBankTransferInstructions(intent.next_action.display_bank_transfer_instructions)
        : null;
      if (bankInstructions) {
        await Payment.updateOne(
          { _id: payment._id, payment_status: 'pending' },
          { $set: { method: 'uk_bank_transfer', ...(intent?.id ? { stripe_payment_intent: intent.id } : {}) } }
        );
      }
      return res.json({
        paid: false,
        status: session.status,
        payment_status: String(payment.payment_status),
        bank_transfer_pending: Boolean(bankInstructions),
        special_request_id: String(specialRequestId),
        payment_id: String(payment._id),
        bank_transfer_instructions: bankInstructions,
      });
    }

    const result = await fulfillPaidPayment({
      sessionId: session.id,
      paymentIntentId:
        typeof session.payment_intent === 'string' ? session.payment_intent : (session.payment_intent?.id ?? null),
      specialRequestId,
      paymentId: String(payment._id),
      amountPence: session.amount_total,
      currency: session.currency,
      expectedCustomerId: req.user!.id,
    });

    const finalSr = result.specialRequest ?? (await SpecialRequest.findById(payment.special_request_id).populate('customers'));
    const finalPayment = result.payment ?? (await Payment.findById(payment._id));
    if (!result.fulfilled && !['already_recorded'].includes(result.reason || '')) {
      return res.status(409).json({
        paid: false,
        reason: result.reason,
        message:
          result.reason === 'special_request_unpayable'
            ? 'This special request is no longer payable. If you were charged, a refund will be issued automatically.'
            : `Payment verification failed (${result.reason})`,
        special_request: finalSr?.toJSON?.() ?? finalSr,
        payment: finalPayment?.toJSON?.() ?? finalPayment,
      });
    }

    return res.json({
      paid: true,
      special_request: finalSr?.toJSON?.() ?? finalSr,
      payment: finalPayment?.toJSON?.() ?? finalPayment,
    });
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

/** Return Stripe-hosted bank transfer instructions for a pending bank transfer payment (owner-scoped). */
router.get(
  '/:paymentId/bank-instructions',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!Types.ObjectId.isValid(req.params.paymentId)) {
      return res.status(400).json({ message: 'Invalid payment_id' });
    }
    const payment = await Payment.findOne({ _id: req.params.paymentId, customer_id: req.user!.id });
    if (!payment) return res.status(404).json({ message: 'Payment not found' });
    if (payment.payment_status === 'successful' || payment.payment_status === 'refunded') {
      return res.json({ available: false, reason: 'already_paid', payment: payment.toJSON() });
    }

    // Only bank-transfer/pending payments can have display instructions.
    const sessionId = payment.stripe_session_id;
    const intentId = payment.stripe_payment_intent || (String(payment.provider_reference || '').startsWith('pi_') ? String(payment.provider_reference) : null);
    if (!sessionId && !intentId) {
      return res.json({ available: false, reason: 'no_stripe_reference', payment: payment.toJSON() });
    }

    const stripe = getStripe();
    let instructions: any = null;
    let sessionStatus: string | null = null;
    let hostedUrl: string | null = null;

    if (sessionId) {
      try {
        const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['payment_intent'] });
        sessionStatus = session.status;
        hostedUrl = session.url || null;
        const pi: any = typeof session.payment_intent === 'object' ? session.payment_intent : null;
        instructions = pi?.next_action?.display_bank_transfer_instructions || null;
        // If paid, report clearly.
        if (session.payment_status === 'paid') {
          return res.json({ available: false, reason: 'already_paid', payment: payment.toJSON() });
        }
      } catch (err) {
        console.error('Could not retrieve checkout session for bank instructions:', err);
      }
    }

    if (!instructions && intentId) {
      try {
        const pi: any = await stripe.paymentIntents.retrieve(intentId);
        if (pi?.status === 'succeeded') {
          return res.json({ available: false, reason: 'already_paid', payment: payment.toJSON() });
        }
        instructions = pi?.next_action?.display_bank_transfer_instructions || null;
      } catch (err) {
        console.error('Could not retrieve payment intent for bank instructions:', err);
      }
    }

    if (!instructions) {
      return res.json({ available: false, reason: 'instructions_not_available', session_status: sessionStatus, hosted_url: hostedUrl, payment: payment.toJSON() });
    }

    if (payment.payment_status === 'pending') {
      await Payment.updateOne({ _id: payment._id, payment_status: 'pending' }, { $set: { method: 'uk_bank_transfer' } });
    }

    res.json({
      available: true,
      session_status: sessionStatus,
      hosted_url: hostedUrl,
      instructions: pickBankTransferInstructions(instructions),
      payment: (await Payment.findById(payment._id))?.toJSON() ?? payment.toJSON(),
    });
  })
);


/** Create (or reuse) a Stripe Checkout Session for an accepted special request. */
async function createSpecialRequestCheckout(req: any, res: any) {
  const specialRequestId = req.body?.special_request_id;
  if (!specialRequestId || !Types.ObjectId.isValid(String(specialRequestId))) {
    return res.status(400).json({ message: 'A valid special_request_id is required' });
  }

  const sr = await SpecialRequest.findOne({ _id: specialRequestId, customer_id: req.user!.id }).populate('customers');
  if (!sr) return res.status(404).json({ message: 'Special request not found' });

  const status = String((sr as any).status);
  const paymentStatus = String((sr as any).payment_status || 'unpaid');
  if (paymentStatus === 'paid' || status === 'paid' || status === 'completed' || status === 'confirmed' || status === 'in_progress') {
    const existing = await Payment.findOne({ special_request_id: sr._id, customer_id: req.user!.id });
    return res.json({ already_paid: true, special_request: sr.toJSON(), payment: existing?.toJSON() ?? null });
  }
  if (UNPAYABLE_SPECIAL_REQUEST_STATUSES.includes(status)) {
    return res.status(400).json({ message: 'This special request can no longer be paid for' });
  }
  if (!['awaiting_payment', 'accepted'].includes(status) || !(sr as any).review_confirmed) {
    return res.status(400).json({ message: 'This special request is not ready for payment yet. Please wait for admin review and approval.' });
  }

  const amount = Number((sr as any).quoted_price_pence);
  if (!Number.isInteger(amount) || amount <= 0) {
    return res.status(400).json({ message: 'A valid admin-approved price is required before payment' });
  }
  const currency = String((sr as any).currency || 'GBP').toLowerCase();
  if (currency !== STRIPE_CURRENCY) {
    return res.status(400).json({ message: 'Unsupported payment currency' });
  }

  let payment = await Payment.findOne({ special_request_id: sr._id });
  if (!payment) {
    payment = await Payment.create({
      payment_type: 'special_request',
      special_request_id: sr._id,
      customer_id: req.user!.id,
      amount_pence: amount,
      currency: 'GBP',
      method: 'card',
      payment_status: 'pending',
      provider: 'stripe',
    });
  } else {
    // Keep payment aligned with admin-approved price; never trust client.
    if (payment.payment_status !== 'successful' && payment.payment_status !== 'refunded') {
      await Payment.updateOne({ _id: payment._id }, { $set: { amount_pence: amount, currency: 'GBP', payment_type: 'special_request' } });
      payment.amount_pence = amount as any;
      (payment as any).currency = 'GBP';
      (payment as any).payment_type = 'special_request';
    }
  }

  if (payment.payment_status === 'successful' || paymentStatus === 'paid') {
    return res.json({ already_paid: true, special_request: sr.toJSON(), payment: payment.toJSON() });
  }
  if (payment.payment_status === 'refunded') {
    return res.status(400).json({ message: 'This payment has been refunded' });
  }

  const stripe = getStripe();

  if (payment.stripe_session_id) {
    try {
      const existing = await stripe.checkout.sessions.retrieve(payment.stripe_session_id);
      const notExpired = !existing.expires_at || existing.expires_at * 1000 > Date.now() + 60_000;
      if (existing.status === 'open' && existing.url && notExpired) {
        return res.json({
          sessionId: existing.id,
          url: existing.url,
          payment_id: String(payment._id),
          special_request_id: String(sr._id),
          amount_pence: amount,
          currency: (sr as any).currency || 'GBP',
        });
      }
    } catch {}
  }

  const locked = await Payment.findOneAndUpdate(
    {
      _id: payment._id,
      payment_status: { $nin: ['successful', 'refunded'] },
      $or: [{ checkout_lock_expires_at: null }, { checkout_lock_expires_at: { $lt: Date.now() } }],
    },
    { $set: { checkout_lock_expires_at: Date.now() + 20_000 } },
    { new: true }
  );
  if (!locked) {
    for (let i = 0; i < 16; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const latest: any = await Payment.findById(payment._id);
      if (latest?.stripe_session_id) {
        try {
          const existing = await stripe.checkout.sessions.retrieve(latest.stripe_session_id);
          if (existing.status === 'open' && existing.url) {
            return res.json({
              sessionId: existing.id,
              url: existing.url,
              payment_id: String(payment._id),
              special_request_id: String(sr._id),
              amount_pence: amount,
              currency: (sr as any).currency || 'GBP',
            });
          }
        } catch {}
      }
      if (latest && !latest.checkout_lock_expires_at) break;
    }
    return res.status(409).json({ message: 'Checkout is already being started; please retry' });
  }

  try {
    const current = await SpecialRequest.findById(sr._id);
    if (!current) return res.status(404).json({ message: 'Special request not found' });
    const currentStatus = String((current as any).status);
    if (UNPAYABLE_SPECIAL_REQUEST_STATUSES.includes(currentStatus) || String((current as any).payment_status) === 'paid') {
      return res.status(400).json({ message: 'This special request can no longer be paid for' });
    }
    if (!['awaiting_payment', 'accepted'].includes(currentStatus) || !(current as any).review_confirmed) {
      return res.status(400).json({ message: 'This special request is not ready for payment yet' });
    }
    const currentAmount = Number((current as any).quoted_price_pence);
    if (!Number.isInteger(currentAmount) || currentAmount <= 0) {
      return res.status(400).json({ message: 'A valid admin-approved price is required before payment' });
    }

    const reservedPayment = await Payment.findOneAndUpdate(
      { _id: payment._id, payment_status: { $nin: ['successful', 'refunded'] } },
      { $inc: { checkout_attempt: 1 }, $set: { payment_status: 'pending', amount_pence: currentAmount, currency: 'GBP', payment_type: 'special_request' } },
      { new: true }
    );
    if (!reservedPayment) return res.status(409).json({ message: 'This payment has already been settled' });
    const attempt = Number(reservedPayment.checkout_attempt);

    const customer = await Customer.findById(req.user!.id);
    const frontendUrl = getFrontendUrl();
    const requestName = `Special request — ${String((current as any).shoot_type || 'Photoshoot')}`;
    const stripeCustomerId = await getOrCreateStripeCustomer(stripe, customer);

    const cardParams = {
      mode: 'payment',
      billing_address_collection: 'required',
      locale: CHECKOUT_LOCALE,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency,
            unit_amount: currentAmount,
            product_data: {
              name: `${requestName} — BookMyShoot`,
              description: `Special request ${String(current._id)}${(current as any).preferred_date ? ' on ' + String((current as any).preferred_date) : ''}`,
            },
          },
        },
      ],
      customer_email: customer?.email || req.user!.email,
      client_reference_id: String(current._id),
      metadata: {
        payment_type: 'special_request',
        special_request_id: String(current._id),
        payment_id: String(payment._id),
        customer_id: String((current as any).customer_id),
        shoot_type: String((current as any).shoot_type || ''),
      },
      payment_intent_data: {
        description: `BookMyShoot special request ${String(current._id)}`,
        metadata: {
          payment_type: 'special_request',
          special_request_id: String(current._id),
          payment_id: String(payment._id),
          customer_id: String((current as any).customer_id),
        },
      },
      success_url: `${frontendUrl}/dashboard/special-requests?payment=success&session_id={CHECKOUT_SESSION_ID}&request_id=${String(current._id)}`,
      cancel_url: `${frontendUrl}/dashboard/special-requests?payment=cancelled&request_id=${String(current._id)}`,
    };

    let session;
    if (stripeCustomerId) {
      const bankParams = {
        ...cardParams,
        customer: stripeCustomerId,
        customer_email: undefined,
        customer_update: { address: 'auto' },
        allowed_payment_method_types: ['card', 'customer_balance'],
        payment_method_options: {
          customer_balance: {
            funding_type: 'bank_transfer' as const,
            bank_transfer: { type: 'gb_bank_transfer' as const },
          },
        },
      };
      try {
        session = await stripe.checkout.sessions.create(bankParams, {
          idempotencyKey: `checkout-sr-${String(payment._id)}-v${attempt}`,
        });
      } catch (err: any) {
        console.warn('UK bank transfer unavailable for special request checkout; falling back to card-only.', err?.raw?.message || err?.message || err);
      }
    }

    if (!session) {
      try {
        const fallbackParams = stripeCustomerId
          ? { ...cardParams, customer: stripeCustomerId, customer_email: undefined, customer_update: { address: 'auto' } }
          : cardParams;
        session = await stripe.checkout.sessions.create(fallbackParams, {
          idempotencyKey: `checkout-sr-${String(payment._id)}-v${attempt}-card`,
        });
      } catch (err: any) {
        const msg = String(err?.raw?.message || err?.message || '');
        console.error('Stripe special request checkout session creation failed:', err);
        return res.status(502).json({ message: `Could not start secure payment: ${msg || 'Stripe could not start checkout'}` });
      }
    }

    const saved = await Payment.updateOne(
      { _id: payment._id, checkout_attempt: attempt, payment_status: { $nin: ['successful', 'refunded'] } },
      {
        $set: {
          payment_status: 'pending',
          stripe_session_id: session.id,
          provider_reference: session.id,
          failure_reason: null,
          payment_type: 'special_request',
          amount_pence: currentAmount,
          currency: 'GBP',
        },
      }
    );
    if (!saved.matchedCount) {
      try { await stripe.checkout.sessions.expire(session.id); } catch {}
      return res.status(409).json({ message: 'Payment state changed; please refresh' });
    }

    await SpecialRequest.updateOne(
      { _id: current._id },
      { $set: { stripe_session_id: session.id, payment_id: payment._id, payment_status: 'pending' } }
    );

    return res.json({
      sessionId: session.id,
      url: session.url,
      payment_id: String(payment._id),
      special_request_id: String(current._id),
      amount_pence: currentAmount,
      currency: (current as any).currency || 'GBP',
    });
  } finally {
    await Payment.updateOne({ _id: payment._id }, { $set: { checkout_lock_expires_at: null } });
  }
}

router.post('/special-request-checkout', requireAuth, asyncHandler(createSpecialRequestCheckout));

/** Current payment state for a special request (owner-scoped). */
router.get(
  '/special-request/:specialRequestId',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!Types.ObjectId.isValid(req.params.specialRequestId)) {
      return res.status(400).json({ message: 'Invalid special_request_id' });
    }
    const sr = await SpecialRequest.findOne({ _id: req.params.specialRequestId, customer_id: req.user!.id });
    if (!sr) return res.status(404).json({ message: 'Special request not found' });
    const payment = await Payment.findOne({ special_request_id: sr._id, customer_id: req.user!.id });
    res.json({ special_request: sr.toJSON(), payment: payment?.toJSON() ?? null });
  })
);
export default router;



