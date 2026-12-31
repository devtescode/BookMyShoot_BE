import mongoose, { Schema } from 'mongoose';

export const SPECIAL_REQUEST_STATUSES = [
  'pending',
  'under_review',
  'quoted',
  'awaiting_payment',
  'accepted',
  'paid',
  'confirmed',
  'in_progress',
  'completed',
  'declined',
  'rejected',
  'closed',
  'cancelled',
] as const;

const specialRequestSchema = new Schema(
  {
    customer_id: { type: Schema.Types.ObjectId, ref: 'Customer', required: true },
    shoot_type: { type: String, required: true, trim: true },
    preferred_date: { type: String, default: null },
    preferred_time: { type: String, default: null },
    location: { type: String, default: '' },
    description: { type: String, required: true },
    reference_image_url: { type: String, default: null },
    reference_image_public_id: { type: String, default: null },
    // Legacy field retained for older records; new submissions do not collect budget.
    budget_note: { type: String, default: null },

    status: { type: String, enum: SPECIAL_REQUEST_STATUSES, default: 'pending' },

    // Admin pricing / review (admin sets this; customer never sets price).
    quoted_price_pence: { type: Number, default: null },
    currency: { type: String, default: 'GBP' },
    admin_note: { type: String, default: null },
    rejection_reason: { type: String, default: null },

    review_confirmed: { type: Boolean, default: false },
    reviewed_at: { type: Date, default: null },
    reviewed_by: { type: Schema.Types.ObjectId, ref: 'Admin', default: null },

    accepted_at: { type: Date, default: null },
    completed_at: { type: Date, default: null },

    // Payment tracking (set only from verified Stripe/payment service flow).
    payment_status: { type: String, enum: ['unpaid', 'pending', 'paid', 'failed', 'refunded'], default: 'unpaid' },
    payment_id: { type: Schema.Types.ObjectId, ref: 'Payment', default: null },
    stripe_session_id: { type: String, default: null },
    stripe_payment_intent: { type: String, default: null },
    paid_amount_pence: { type: Number, default: null },
    paid_at: { type: Date, default: null },
  },
  {
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
    toJSON: {
      virtuals: true,
      transform: (_doc, ret: any) => {
        ret.id = String(ret._id);
        ret.customer_id = String(ret.customer_id);
        if (ret.reviewed_by) ret.reviewed_by = String(ret.reviewed_by);
        if (ret.payment_id) ret.payment_id = String(ret.payment_id);
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

specialRequestSchema.virtual('customers', { ref: 'Customer', localField: 'customer_id', foreignField: '_id', justOne: true });
specialRequestSchema.index({ customer_id: 1, created_at: -1 });
specialRequestSchema.index({ status: 1, created_at: -1 });

export const SpecialRequest = mongoose.model('SpecialRequest', specialRequestSchema);
