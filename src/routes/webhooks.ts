import type { Request, Response } from 'express';
import type Stripe from 'stripe';
import { getStripe, getStripeWebhookSecret } from '../config/stripe';
import { WebhookEvent } from '../models/WebhookEvent';
import { fulfillPaidPayment, markPaymentFailed } from '../utils/paymentService';

/**
 * Stripe webhook endpoint.
 * Mounted with express.raw({ type: 'application/json' }) BEFORE express.json()
 * so the exact request body is available for signature verification.
 */
export async function handleStripeWebhook(req: Request, res: Response) {
  const signature = req.headers['stripe-signature'];
  if (typeof signature !== 'string' || !signature) {
    return res.status(400).json({ message: 'Missing stripe-signature header' });
  }

  let event: Stripe.Event;
  try {
    // Fails closed if STRIPE_WEBHOOK_SECRET is not configured.
    event = getStripe().webhooks.constructEvent(
      req.body as Buffer | string,
      signature,
      getStripeWebhookSecret()
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Fail closed, but distinguish configuration errors so they can be fixed quickly.
    if (message.includes('STRIPE_WEBHOOK_SECRET')) {
      console.error('Stripe webhook is misconfigured:', message);
      return res.status(500).json({ message: 'Stripe webhook is not configured on the server' });
    }
    console.error('Stripe webhook signature verification failed:', err);
    return res.status(400).json({ message: 'Invalid webhook signature' });
  }

  // Atomically claim the event ID so duplicate deliveries / replays never run twice.
  try {
    await WebhookEvent.create({ event_id: event.id, type: event.type });
  } catch (err: any) {
    if (err?.code === 11000) {
      return res.json({ received: true, duplicate: true });
    }
    console.error('Could not record Stripe webhook event:', err);
    return res.status(500).json({ message: 'Webhook handler failed' });
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        const session = event.data.object as Stripe.Checkout.Session;
        if (session.payment_status === 'paid') {
          const result = await fulfillPaidPayment({
            sessionId: session.id,
            paymentIntentId:
              typeof session.payment_intent === 'string'
                ? session.payment_intent
                : (session.payment_intent?.id ?? null),
            bookingId: session.metadata?.booking_id || session.client_reference_id || null,
            specialRequestId: session.metadata?.special_request_id || null,
            paymentId: session.metadata?.payment_id || null,
            amountPence: session.amount_total,
            currency: session.currency,
          });
          // Deterministic mismatches won't be fixed by retry; log and ack to avoid noisy retries.
          if (result.fulfilled === false && ['amount_mismatch', 'currency_mismatch', 'ownership_mismatch'].includes(result.reason || '')) {
            console.error('Webhook fulfillment rejected (deterministic):', event.id, result.reason);
          }
          // booking_unpayable: auto-refund was attempted; ack (idempotent) to avoid duplicate retries.
          if (result.fulfilled === false && result.reason === 'booking_unpayable') {
            console.warn('Webhook payment settled but booking unpayable (auto-refund attempted):', event.id);
          }
        }
        break;
      }
      case 'checkout.session.expired':
      case 'checkout.session.async_payment_failed': {
        const session = event.data.object as Stripe.Checkout.Session;
        await markPaymentFailed({
          sessionId: session.id,
          bookingId: session.metadata?.booking_id || session.client_reference_id || null,
          specialRequestId: session.metadata?.special_request_id || null,
          reason:
            event.type === 'checkout.session.expired'
              ? 'Checkout session expired'
              : 'Payment could not be completed',
        });
        break;
      }
      case 'payment_intent.succeeded': {
        // Extra safety net for asynchronous methods (e.g. UK Bank Transfer).
        // fulfillPaidPayment is fully idempotent if checkout.session.async_payment_succeeded also fires.
        const intent = event.data.object as Stripe.PaymentIntent;
        if (intent.status === 'succeeded') {
          const result = await fulfillPaidPayment({
            paymentIntentId: intent.id,
            bookingId: intent.metadata?.booking_id || null,
            specialRequestId: intent.metadata?.special_request_id || null,
            paymentId: intent.metadata?.payment_id || null,
            amountPence: intent.amount_received,
            currency: intent.currency,
          });
          if (result.fulfilled === false && ['amount_mismatch', 'currency_mismatch', 'ownership_mismatch'].includes(result.reason || '')) {
            console.error('Webhook fulfillment rejected (deterministic):', event.id, result.reason);
          }
          if (result.fulfilled === false && result.reason === 'booking_unpayable') {
            console.warn('Webhook payment settled but booking unpayable (auto-refund attempted):', event.id);
          }
        }
        break;
      }
      case 'payment_intent.payment_failed': {
        const intent = event.data.object as Stripe.PaymentIntent;
        await markPaymentFailed({
          paymentIntentId: intent.id,
          bookingId: intent.metadata?.booking_id || null,
          specialRequestId: intent.metadata?.special_request_id || null,
          reason: intent.last_payment_error?.message || 'Card payment failed',
        });
        break;
      }
      default:
        break;
    }
    res.json({ received: true });
  } catch (err) {
    // Allow Stripe to retry if processing failed.
    await WebhookEvent.deleteOne({ event_id: event.id }).catch(() => {});
    console.error('Error handling Stripe webhook', event.type, err);
    // 500 tells Stripe to retry delivery.
    res.status(500).json({ message: 'Webhook handler failed' });
  }
}

