import mongoose, { Schema } from 'mongoose';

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
    budget_note: { type: String, default: null },
    status: { type: String, enum: ['pending', 'quoted', 'accepted', 'declined', 'closed', 'completed'], default: 'pending' },
    quoted_price_pence: { type: Number, default: null },
    currency: { type: String, default: 'GBP' },
    admin_note: { type: String, default: null },
    accepted_at: { type: Date, default: null },
    completed_at: { type: Date, default: null },
  },
  {
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
    toJSON: {
      virtuals: true,
      transform: (_doc, ret: any) => {
        ret.id = String(ret._id);
        ret.customer_id = String(ret.customer_id);
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

specialRequestSchema.virtual('customers', { ref: 'Customer', localField: 'customer_id', foreignField: '_id', justOne: true });

export const SpecialRequest = mongoose.model('SpecialRequest', specialRequestSchema);
