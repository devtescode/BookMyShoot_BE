import 'dotenv/config';
import Stripe from 'stripe';

/**
 * Read an env var tolerating legacy keys that had trailing whitespace in .env.
 * The Stripe secret key is ONLY ever used on the server.
 */
function readEnv(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  for (const key of Object.keys(process.env)) {
    if (names.includes(key.trim())) {
      const value = process.env[key]?.trim();
      if (value) return value;
    }
  }
  return undefined;
}

let cached: Stripe | null = null;

export function getStripeSecretKey(): string {
  const key = readEnv('STRIPE_SECRET_KEY', 'API_SECRET_STRIPE');
  if (!key) {
    throw new Error(
      'Stripe is not configured. Set STRIPE_SECRET_KEY (or the existing API_SECRET_STRIPE) in the backend .env file.'
    );
  }
  return key;
}

export function getStripe(): Stripe {
  if (!cached) cached = new Stripe(getStripeSecretKey());
  return cached;
}

export function getStripeWebhookSecret(): string {
  const secret = readEnv('STRIPE_WEBHOOK_SECRET');
  if (!secret) {
    throw new Error(
      'Stripe webhooks are not configured. Set STRIPE_WEBHOOK_SECRET from your Stripe webhook endpoint in the backend .env file.'
    );
  }
  return secret;
}

/** First configured frontend origin, used to build checkout return URLs. */
export function getFrontendUrl(): string {
  const raw = readEnv('CLIENT_URL') || 'https://book-my-shoot-theta.vercel.app';
  return raw.split(',')[0].trim().replace(/\/+$/, '');
}

/** GBP is the only payment currency; en-GB localises Checkout for UK customers. */
export const STRIPE_CURRENCY = 'gbp';
export const CHECKOUT_LOCALE = 'en-GB';
