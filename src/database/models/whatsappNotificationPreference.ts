import mongoose, { Schema } from "mongoose";

export const WHATSAPP_NOTIFICATION_CATEGORIES = ["SECURITY", "TRADE", "PAYMENTS", "LOGISTICS", "DOCUMENTS"] as const;

const AuditSchema = new Schema({ action: { type: String, required: true }, actorId: { type: Schema.Types.ObjectId, default: null }, actorRole: { type: String, default: "" }, detail: { type: Schema.Types.Mixed, default: null }, at: { type: Date, default: Date.now } }, { _id: false });

const WhatsappNotificationPreferenceSchema = new Schema({
  associateId: { type: Schema.Types.ObjectId, ref: "Associate", required: true, unique: true, index: true },
  recipientE164: { type: String, default: "", trim: true },
  verifiedAt: { type: Date, default: null },
  consentAt: { type: Date, default: null },
  withdrawnAt: { type: Date, default: null },
  masterEnabled: { type: Boolean, default: false, index: true },
  categories: {
    SECURITY: { type: Boolean, default: true }, TRADE: { type: Boolean, default: true },
    PAYMENTS: { type: Boolean, default: true }, LOGISTICS: { type: Boolean, default: true },
    DOCUMENTS: { type: Boolean, default: true },
  },
  suppressionReason: { type: String, enum: ["", "USER_OPT_OUT", "ADMIN_SUSPENDED", "NUMBER_CHANGED"], default: "" },
  adminSuspendedAt: { type: Date, default: null }, adminSuspendedBy: { type: Schema.Types.ObjectId, default: null },
  consentVersion: { type: String, default: "whatsapp-notifications-v1" },
  audit: { type: [AuditSchema], default: [] },
}, { timestamps: true });

WhatsappNotificationPreferenceSchema.index({ masterEnabled: 1, verifiedAt: 1, consentAt: 1 });
export const WhatsappNotificationPreferenceModel = mongoose.model("WhatsappNotificationPreference", WhatsappNotificationPreferenceSchema);
