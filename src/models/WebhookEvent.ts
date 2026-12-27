import mongoose, { Schema } from 'mongoose';

/** Tracks processed Stripe event IDs so webhook retries never run twice. */
const webhookEventSchema = new Schema(
  {
    event_id: { type: String, required: true, unique: true },
    type: { type: String, required: true },
  },
  { timestamps: { createdAt: 'created_at', updatedAt: false } }
);

export const WebhookEvent = mongoose.model('WebhookEvent', webhookEventSchema);
