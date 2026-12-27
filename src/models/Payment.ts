import mongoose, { Schema } from 'mongoose';

const paymentSchema = new Schema(
  {
    booking_id: { type: Schema.Types.ObjectId, ref: 'Booking', required: true },
    customer_id: { type: Schema.Types.ObjectId, ref: 'Customer', required: true },
    amount_pence: { type: Number, required: true },
    currency: { type: String, default: 'GBP' },
    method: { type: String, default: 'card' },
    payment_status: { type: String, enum: ['pending', 'successful', 'failed', 'refunded'], default: 'pending' },
    provider: { type: String, default: 'stripe' },
    provider_reference: { type: String, default: null },
    stripe_session_id: { type: String, default: null },
    stripe_payment_intent: { type: String, default: null },
    checkout_attempt: { type: Number, default: 0 },
    checkout_lock_expires_at: { type: Number, default: null },
    paid_at: { type: Date, default: null },
    failure_reason: { type: String, default: null },
    refunded_at: { type: Date, default: null },
  },
  {
    timestamps: { createdAt: 'created_at', updatedAt: false },
    toJSON: {
      virtuals: true,
      transform: (_doc, ret: any) => {
        ret.id = String(ret._id);
        ret.booking_id = String(ret.booking_id);
        ret.customer_id = String(ret.customer_id);
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

// One payment per booking prevents duplicate charges / duplicate checkout rows.
paymentSchema.index({ booking_id: 1 }, { unique: true });
paymentSchema.index({ stripe_session_id: 1 }, { sparse: true, unique: true });
paymentSchema.index({ stripe_payment_intent: 1 }, { sparse: true, unique: true });

paymentSchema.virtual('bookings', { ref: 'Booking', localField: 'booking_id', foreignField: '_id', justOne: true });

export const Payment = mongoose.model('Payment', paymentSchema);
