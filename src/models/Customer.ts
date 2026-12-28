import mongoose, { Schema, type InferSchemaType } from 'mongoose';

const customerSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    password_hash: { type: String, required: true },
    first_name: { type: String, required: true, trim: true },
    last_name: { type: String, required: true, trim: true },
    phone: { type: String, default: null },
    avatar_url: { type: String, default: null },
    avatar_public_id: { type: String, default: null },
    stripe_customer_id: { type: String, default: null },
    // Optional, customer-chosen ISO 3166-1 alpha-2 billing country (never auto-assigned).
    billing_country: {
      type: String,
      default: null,
      uppercase: true,
      trim: true,
      match: /^[A-Z]{2}$/,
    },
    account_status: { type: String, enum: ['active', 'suspended'], default: 'active' },
  },
  {
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
    toJSON: {
      virtuals: true,
      transform: (_doc, ret: any) => {
        ret.id = String(ret._id);
        delete ret._id;
        delete ret.__v;
        delete ret.password_hash;
        return ret;
      },
    },
  }
);

customerSchema.index({ stripe_customer_id: 1 }, { sparse: true, unique: true });

export type CustomerDoc = InferSchemaType<typeof customerSchema> & { _id: mongoose.Types.ObjectId };
export const Customer = mongoose.model('Customer', customerSchema);

