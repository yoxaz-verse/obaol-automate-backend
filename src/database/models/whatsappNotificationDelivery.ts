import mongoose, { Schema } from "mongoose";

const WhatsappNotificationDeliverySchema = new Schema({
  notificationId: { type: Schema.Types.ObjectId, ref: "Notification", required: true, unique: true, index: true },
  associateId: { type: Schema.Types.ObjectId, ref: "Associate", required: true, index: true },
  recipientE164: { type: String, required: true }, category: { type: String, required: true, index: true },
  templateName: { type: String, required: true }, templateLanguage: { type: String, required: true },
  bodyParameters: { type: [String], default: [], select: false }, buttonSuffix: { type: String, default: "", select: false },
  idempotencyKey: { type: String, required: true, unique: true, index: true }, metaMessageId: { type: String, default: "", index: true },
  status: { type: String, enum: ["QUEUED", "SENDING", "RETRYING", "SENT", "DELIVERED", "READ", "FAILED", "DEAD_LETTER", "CANCELLED"], default: "QUEUED", index: true },
  attempts: { type: Number, default: 0 }, maxAttempts: { type: Number, default: 5 }, nextAttemptAt: { type: Date, default: Date.now, index: true },
  lockedAt: { type: Date, default: null }, lockedBy: { type: String, default: "" },
  failureCode: { type: String, default: "" }, failureMessage: { type: String, default: "" },
  sentAt: { type: Date, default: null }, deliveredAt: { type: Date, default: null }, readAt: { type: Date, default: null }, failedAt: { type: Date, default: null },
}, { timestamps: true });

WhatsappNotificationDeliverySchema.index({ status: 1, nextAttemptAt: 1, lockedAt: 1 });
export const WhatsappNotificationDeliveryModel = mongoose.model("WhatsappNotificationDelivery", WhatsappNotificationDeliverySchema);
