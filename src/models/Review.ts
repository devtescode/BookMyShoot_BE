import mongoose, { Schema } from 'mongoose';

const reviewSchema = new Schema(
  {
    customer_id: { type: Schema.Types.ObjectId, ref: 'Customer', required: true },
    package_id: { type: Schema.Types.ObjectId, ref: 'Package', default: null },
    booking_id: { type: Schema.Types.ObjectId, ref: 'Booking', default: null },
    rating: { type: Number, required: true, min: 1, max: 5 },
    title: { type: String, default: null },
    body: { type: String, required: true },
    admin_reply: { type: String, default: null },
    approved: { type: Boolean, default: false },
  },
  {
    timestamps: { createdAt: 'created_at', updatedAt: false },
    toJSON: {
      virtuals: true,
      transform: (_doc, ret: any) => {
        ret.id = String(ret._id);
        ret.customer_id = String(ret.customer_id);
        ret.package_id = ret.package_id ? String(ret.package_id) : null;
        ret.booking_id = ret.booking_id ? String(ret.booking_id) : null;
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

reviewSchema.virtual('customers', { ref: 'Customer', localField: 'customer_id', foreignField: '_id', justOne: true });
reviewSchema.virtual('packages', { ref: 'Package', localField: 'package_id', foreignField: '_id', justOne: true });

export const Review = mongoose.model('Review', reviewSchema);

