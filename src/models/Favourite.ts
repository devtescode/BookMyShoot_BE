import mongoose, { Schema } from 'mongoose';

const favouriteSchema = new Schema(
  {
    customer_id: { type: Schema.Types.ObjectId, ref: 'Customer', required: true },
    package_id: { type: Schema.Types.ObjectId, ref: 'Package', required: true },
  },
  {
    timestamps: { createdAt: 'created_at', updatedAt: false },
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

favouriteSchema.index({ customer_id: 1, package_id: 1 }, { unique: true });
favouriteSchema.virtual('packages', { ref: 'Package', localField: 'package_id', foreignField: '_id', justOne: true });

export const Favourite = mongoose.model('Favourite', favouriteSchema);

