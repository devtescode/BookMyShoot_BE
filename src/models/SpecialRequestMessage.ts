import mongoose, { Schema } from 'mongoose';

const specialRequestMessageSchema = new Schema(
  {
    special_request_id: { type: Schema.Types.ObjectId, ref: 'SpecialRequest', required: true, index: true },
    customer_id: { type: Schema.Types.ObjectId, ref: 'Customer', required: true, index: true },
    sender_id: { type: Schema.Types.ObjectId, required: true },
    sender_role: { type: String, enum: ['admin', 'customer'], required: true },
    message: { type: String, required: true, trim: true },
    status: { type: String, enum: ['sent', 'delivered', 'read'], default: 'sent' },
    read_at: { type: Date, default: null },
    delivered_at: { type: Date, default: null },
  },
  {
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
    toJSON: {
      virtuals: true,
      transform: (_doc, ret: any) => {
        ret.id = String(ret._id);
        ret.special_request_id = String(ret.special_request_id);
        ret.customer_id = String(ret.customer_id);
        ret.sender_id = String(ret.sender_id);
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

specialRequestMessageSchema.index({ special_request_id: 1, created_at: 1 });

export type SpecialRequestMessageDocument = mongoose.InferSchemaType<typeof specialRequestMessageSchema> & {
  _id: mongoose.Types.ObjectId;
};

export const SpecialRequestMessage =
  (mongoose.models.SpecialRequestMessage as mongoose.Model<SpecialRequestMessageDocument>) ||
  mongoose.model<SpecialRequestMessageDocument>('SpecialRequestMessage', specialRequestMessageSchema);
