import mongoose, { Schema } from 'mongoose';

const bookingSchema = new Schema(
  {
    customer_id: { type: Schema.Types.ObjectId, ref: 'Customer', required: true },
    package_id: { type: Schema.Types.ObjectId, ref: 'Package', required: true },
    booking_reference: { type: String, required: true, unique: true },
    booking_date: { type: String, required: true },
    start_time: { type: String, required: true },
    end_time: { type: String, required: true },
    location: { type: String, required: true },
    customer_notes: { type: String, default: null },
    internal_notes: { type: String, default: null },
    amount_pence: { type: Number, required: true },
    currency: { type: String, default: 'GBP' },
    booking_status: {
      type: String,
      enum: ['pending', 'awaiting_payment', 'confirmed', 'completed', 'cancelled', 'rejected', 'refunded'],
      default: 'pending',
    },
    payment_status: {
      type: String,
      enum: ['unpaid', 'paid', 'refunded', 'failed'],
      default: 'unpaid',
    },
  },
  {
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
    toJSON: {
      virtuals: true,
      transform: (_doc, ret: any) => {
        ret.id = String(ret._id);
        ret.customer_id = String(ret.customer_id);
        ret.package_id = String(ret.package_id);
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

bookingSchema.virtual('packages', { ref: 'Package', localField: 'package_id', foreignField: '_id', justOne: true });
bookingSchema.virtual('customers', { ref: 'Customer', localField: 'customer_id', foreignField: '_id', justOne: true });

export const Booking = mongoose.model('Booking', bookingSchema);

