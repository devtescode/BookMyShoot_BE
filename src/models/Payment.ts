import mongoose, { Schema } from 'mongoose';

const paymentSchema = new Schema(
  {
    payment_type: { type: String, enum: ['package', 'special_request'], default: 'package' },
    booking_id: { type: Schema.Types.ObjectId, ref: 'Booking', default: null },
    special_request_id: { type: Schema.Types.ObjectId, ref: 'SpecialRequest', default: null },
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
        ret.booking_id = ret.booking_id ? String(ret.booking_id) : null;
        ret.special_request_id = ret.special_request_id ? String(ret.special_request_id) : null;
        ret.customer_id = String(ret.customer_id);
        // Backward-compatible label for admin/UI.
        if (!ret.payment_type) ret.payment_type = ret.special_request_id ? 'special_request' : 'package';
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

// One active payment row per package booking (sparse so special-request rows can omit booking_id).
paymentSchema.index({ booking_id: 1 }, { unique: true, sparse: true });
// One active payment row per special request.
paymentSchema.index({ special_request_id: 1 }, { unique: true, sparse: true });
paymentSchema.index({ stripe_session_id: 1 }, { sparse: true, unique: true });
paymentSchema.index({ stripe_payment_intent: 1 }, { sparse: true, unique: true });

paymentSchema.virtual('bookings', { ref: 'Booking', localField: 'booking_id', foreignField: '_id', justOne: true });
paymentSchema.virtual('special_requests', { ref: 'SpecialRequest', localField: 'special_request_id', foreignField: '_id', justOne: true });

export const Payment = mongoose.model('Payment', paymentSchema);
