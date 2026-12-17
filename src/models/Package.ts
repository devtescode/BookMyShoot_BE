import mongoose, { Schema } from 'mongoose';

const packageSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true, trim: true },
    tagline: { type: String, default: null },
    description: { type: String, required: true },
    price_pence: { type: Number, required: true },
    duration_minutes: { type: Number, required: true },
    num_edited_photos: { type: Number, required: true },
    inclusions: { type: [String], default: [] },
    cover_image_url: { type: String, default: null },
    cover_image_public_id: { type: String, default: null },
    category_id: { type: Schema.Types.ObjectId, ref: 'Category', default: null },
    featured: { type: Boolean, default: false },
    available: { type: Boolean, default: true },
    sort_order: { type: Number, default: 0 },
  },
  {
    toJSON: {
      virtuals: true,
      transform: (_doc, ret: any) => {
        ret.id = String(ret._id);
        ret.category_id = ret.category_id ? String(ret.category_id) : null;
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

packageSchema.virtual('categories', {
  ref: 'Category',
  localField: 'category_id',
  foreignField: '_id',
  justOne: true,
});

export const Package = mongoose.model('Package', packageSchema);

