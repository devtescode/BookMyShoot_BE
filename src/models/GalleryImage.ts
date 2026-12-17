import mongoose, { Schema } from 'mongoose';

const galleryImageSchema = new Schema(
  {
    title: { type: String, required: true, trim: true },
    caption: { type: String, default: null },
    image_url: { type: String, required: true },
    image_public_id: { type: String, default: null },
    category_id: { type: Schema.Types.ObjectId, ref: 'Category', default: null },
    category_label: { type: String, default: null, trim: true },
    featured: { type: Boolean, default: false },
    sort_order: { type: Number, default: 0 },
  },
  {
    timestamps: { createdAt: 'created_at', updatedAt: false },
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

galleryImageSchema.virtual('categories', {
  ref: 'Category',
  localField: 'category_id',
  foreignField: '_id',
  justOne: true,
});

export const GalleryImage = mongoose.model('GalleryImage', galleryImageSchema);

