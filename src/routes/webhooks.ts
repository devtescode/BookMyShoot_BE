import type { Request, Response } from 'express';
import type Stripe from 'stripe';
import { getStripe, getStripeWebhookSecret } from '../config/stripe';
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
    console.error('Stripe webhook signature verification failed:', err);
    return res.status(400).json({ message: 'Invalid webhook signature' });
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        const session = event.data.object as Stripe.Checkout.Session;
        if (session.payment_status === 'paid') {
          await fulfillPaidPayment({
            sessionId: session.id,
            paymentIntentId:
              typeof session.payment_intent === 'string'
                ? session.payment_intent
                : (session.payment_intent?.id ?? null),
            bookingId: session.metadata?.booking_id || session.client_reference_id || null,
            paymentId: session.metadata?.payment_id || null,
            amountPence: session.amount_total,
            currency: session.currency,
          });
        }
        break;
      }
      case 'checkout.session.expired':
      case 'checkout.session.async_payment_failed': {
        const session = event.data.object as Stripe.Checkout.Session;
        await markPaymentFailed({
          sessionId: session.id,
          bookingId: session.metadata?.booking_id || session.client_reference_id || null,
          reason:
            event.type === 'checkout.session.expired'
              ? 'Checkout session expired'
              : 'Payment could not be completed',
        });
        break;
      }
      case 'payment_intent.payment_failed': {
        const intent = event.data.object as Stripe.PaymentIntent;
        await markPaymentFailed({
          paymentIntentId: intent.id,
          bookingId: intent.metadata?.booking_id || null,
          reason: intent.last_payment_error?.message || 'Card payment failed',
        });
        break;
      }
      default:
        break;
    }
    res.json({ received: true });
  } catch (err) {
    console.error('Error handling Stripe webhook', event.type, err);
    // 500 tells Stripe to retry delivery.
    res.status(500).json({ message: 'Webhook handler failed' });
  }
}
