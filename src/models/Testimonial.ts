import mongoose, { Schema } from 'mongoose';

const testimonialSchema = new Schema(
  {
    author_name: { type: String, required: true },
    author_location: { type: String, default: null },
    rating: { type: Number, required: true, min: 1, max: 5 },
    quote: { type: String, required: true },
    sort_order: { type: Number, default: 0 },
  },
  {
    toJSON: {
      virtuals: true,
      transform: (_doc, ret: any) => {
        ret.id = String(ret._id);
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

export const Testimonial = mongoose.model('Testimonial', testimonialSchema);

