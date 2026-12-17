import mongoose, { Schema } from 'mongoose';

const settingsSchema = new Schema(
  {
    key: { type: String, default: 'main', unique: true },
    business_name: { type: String, default: 'BookMyShoot' },
    business_email: { type: String, default: '' },
    contact_phone: { type: String, default: '' },
    business_location: { type: String, default: '' },
    instagram_url: { type: String, default: null },
    facebook_url: { type: String, default: null },
    twitter_url: { type: String, default: null },
    booking_policy: { type: String, default: null },
    cancellation_policy: { type: String, default: null },
    payment_configured: { type: Boolean, default: false },
    email_notifications: { type: Boolean, default: true },
    sms_notifications: { type: Boolean, default: false },
  },
  {
    toJSON: {
      virtuals: true,
      transform: (_doc, ret: any) => {
        ret.id = 1; // frontend expects id: number (1)
        delete ret._id;
        delete ret.__v;
        delete ret.key;
        return ret;
      },
    },
  }
);

export const BusinessSettings = mongoose.model('BusinessSettings', settingsSchema);

