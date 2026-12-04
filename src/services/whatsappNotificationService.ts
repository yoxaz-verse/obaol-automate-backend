import crypto from "crypto";
import { WhatsappNotificationDeliveryModel } from "../database/models/whatsappNotificationDelivery";
import { WhatsappNotificationPreferenceModel } from "../database/models/whatsappNotificationPreference";
import { notificationWhatsappSpec } from "../utils/whatsappNotificationRegistry";
import { sendCentralWhatsappTemplate } from "./whatsappService";

const workerId = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
const retryDelay = (attempt: number) => Math.min(60 * 60 * 1000, 30_000 * 2 ** Math.max(0, attempt - 1)) + Math.floor(Math.random() * 5_000);
const sanitizeError = (error: any) => ({ code: String(error?.code || "SEND_FAILED").slice(0, 80), message: String(error?.message || "WhatsApp notification failed").replace(/Bearer\s+\S+/gi, "Bearer [redacted]").slice(0, 300) });

export const enqueueWhatsappNotifications = async (notifications: any[]) => {
  const associateRows = notifications.filter(row => String(row.recipientRole) === "Associate");
  if (!associateRows.length) return 0;
  const preferences: any[] = await WhatsappNotificationPreferenceModel.find({ associateId: { $in: associateRows.map(row => row.recipientUserId) }, masterEnabled: true, verifiedAt: { $ne: null }, consentAt: { $ne: null }, suppressionReason: "", adminSuspendedAt: null }).lean();
  const byAssociate = new Map(preferences.map(row => [String(row.associateId), row]));
  const operations: any[] = associateRows.flatMap(notification => {
    const preference = byAssociate.get(String(notification.recipientUserId));
    const spec = notificationWhatsappSpec(notification);
    if (!preference || !spec || preference.categories?.[spec.category] === false) return [];
    const idempotencyKey = `notification:${notification._id}`;
    return [{ updateOne: { filter: { idempotencyKey }, update: { $setOnInsert: { notificationId: notification._id, associateId: notification.recipientUserId, recipientE164: preference.recipientE164, category: spec.category, templateName: spec.templateName, templateLanguage: spec.language, bodyParameters: spec.bodyParameters, buttonSuffix: spec.buttonSuffix, idempotencyKey, status: "QUEUED", nextAttemptAt: new Date() } }, upsert: true } }];
  });
  if (!operations.length) return 0;
  const result: any = await WhatsappNotificationDeliveryModel.bulkWrite(operations, { ordered: false });
  return Number(result.upsertedCount || 0);
};

export const processWhatsappNotificationQueue = async (limit = 25) => {
  let processed = 0;
  for (let index = 0; index < limit; index += 1) {
    const stale = new Date(Date.now() - 5 * 60 * 1000);
    const row: any = await WhatsappNotificationDeliveryModel.findOneAndUpdate(
      { status: { $in: ["QUEUED", "RETRYING"] }, nextAttemptAt: { $lte: new Date() }, $or: [{ lockedAt: null }, { lockedAt: { $lt: stale } }] },
      { $set: { status: "SENDING", lockedAt: new Date(), lockedBy: workerId }, $inc: { attempts: 1 } },
      { new: true, sort: { nextAttemptAt: 1 } }
    ).select("+bodyParameters +buttonSuffix");
    if (!row) break;
    processed += 1;
    try {
      const preference: any = await WhatsappNotificationPreferenceModel.findOne({ associateId: row.associateId }).lean();
      if (!preference?.masterEnabled || preference.suppressionReason || preference.adminSuspendedAt || preference.recipientE164 !== row.recipientE164 || preference.categories?.[row.category] === false) {
        row.status = "CANCELLED"; row.lockedAt = null; row.lockedBy = ""; await row.save(); continue;
      }
      row.metaMessageId = await sendCentralWhatsappTemplate({ to: row.recipientE164, templateName: row.templateName, language: row.templateLanguage, bodyParameters: row.bodyParameters || [], buttonSuffix: row.buttonSuffix || undefined });
      row.status = "SENT"; row.sentAt = new Date(); row.failureCode = ""; row.failureMessage = ""; row.lockedAt = null; row.lockedBy = ""; await row.save();
    } catch (error: any) {
      const failure = sanitizeError(error), permanent = Boolean(error?.permanent) || row.attempts >= row.maxAttempts;
      row.status = permanent ? "DEAD_LETTER" : "RETRYING"; row.failureCode = failure.code; row.failureMessage = failure.message; row.failedAt = permanent ? new Date() : null; row.nextAttemptAt = permanent ? null : new Date(Date.now() + retryDelay(row.attempts)); row.lockedAt = null; row.lockedBy = ""; await row.save();
    }
  }
  return processed;
};

export const retryWhatsappNotification = async (id: string) => WhatsappNotificationDeliveryModel.findOneAndUpdate(
  { _id: id, status: { $in: ["FAILED", "DEAD_LETTER"] } },
  { $set: { status: "QUEUED", attempts: 0, nextAttemptAt: new Date(), failedAt: null, failureCode: "", failureMessage: "", lockedAt: null, lockedBy: "" } },
  { new: true }
).lean();
