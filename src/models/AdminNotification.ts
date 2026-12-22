import mongoose, { Schema } from 'mongoose';

const adminNotificationSchema = new Schema(
  {
    title: { type: String, required: true },
    body: { type: String, default: '' },
    type: { type: String, enum: ['info', 'success', 'warning'], default: 'info' },
    is_read: { type: Boolean, default: false },
    link: { type: String, default: null },
    metadata: { type: Schema.Types.Mixed, default: null },
  },
  {
    timestamps: { createdAt: 'created_at', updatedAt: false },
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

export type AdminNotificationDocument = mongoose.InferSchemaType<typeof adminNotificationSchema> & { _id: mongoose.Types.ObjectId };

export const AdminNotification = (mongoose.models.AdminNotification as mongoose.Model<AdminNotificationDocument>) ||
  mongoose.model<AdminNotificationDocument>('AdminNotification', adminNotificationSchema);
