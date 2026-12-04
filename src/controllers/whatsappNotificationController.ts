import { Request, Response, NextFunction } from "express";
import { WhatsappNotificationPreferenceModel, WHATSAPP_NOTIFICATION_CATEGORIES } from "../database/models/whatsappNotificationPreference";
import { WhatsappNotificationDeliveryModel } from "../database/models/whatsappNotificationDelivery";
import { CompanyWhatsappConnectionModel } from "../database/models/companyWhatsappConnection";
import verificationService from "../services/verification.service";
import { centralWhatsappConfiguration } from "../services/whatsappService";
import { retryWhatsappNotification } from "../services/whatsappNotificationService";

const role = (req: Request) => String(req.user?.role || "").toLowerCase();
const associateId = (req: Request) => {
  if (role(req) !== "associate") throw Object.assign(new Error("Associate access required."), { statusCode: 403 });
  return String(req.user?.id || "");
};
const requireAdmin = (req: Request) => {
  if (role(req) !== "admin") throw Object.assign(new Error("Administrator access required."), { statusCode: 403 });
};
const normalizeE164 = (value: unknown) => {
  const raw = String(value || "").trim();
  if (!/^\+[1-9]\d{7,14}$/.test(raw)) throw Object.assign(new Error("Enter a valid WhatsApp number in E.164 format, for example +919876543210."), { statusCode: 400 });
  return raw;
};
const publicPreference = (row: any) => ({
  recipientE164: row?.recipientE164 || "", verifiedAt: row?.verifiedAt || null,
  consentAt: row?.consentAt || null, withdrawnAt: row?.withdrawnAt || null,
  masterEnabled: Boolean(row?.masterEnabled), categories: row?.categories || Object.fromEntries(WHATSAPP_NOTIFICATION_CATEGORIES.map(key => [key, true])),
  suppressionReason: row?.suppressionReason || "", adminSuspendedAt: row?.adminSuspendedAt || null,
});

export class WhatsappNotificationController {
  async preferences(req: Request, res: Response, next: NextFunction) { try {
    const id = associateId(req), row = await WhatsappNotificationPreferenceModel.findOne({ associateId: id }).lean();
    res.json({ success: true, data: publicPreference(row) });
  } catch (e) { next(e); } }

  async requestVerification(req: Request, res: Response, next: NextFunction) { try {
    const id = associateId(req), phone = normalizeE164(req.body?.phone);
    let row: any = await WhatsappNotificationPreferenceModel.findOne({ associateId: id });
    if (!row) row = new WhatsappNotificationPreferenceModel({ associateId: id });
    if (row.recipientE164 && row.recipientE164 !== phone) {
      row.verifiedAt = null; row.consentAt = null; row.masterEnabled = false; row.suppressionReason = "NUMBER_CHANGED";
      row.audit.push({ action: "NUMBER_CHANGED", actorId: id, actorRole: "Associate", detail: { from: row.recipientE164, to: phone } });
    }
    row.recipientE164 = phone;
    await row.save();
    await verificationService.initiateVerification(id, "Associate", "whatsapp", req.ip || "", String(req.headers["user-agent"] || ""), undefined, "en", { phone });
    res.json({ success: true, message: "Verification code sent on WhatsApp." });
  } catch (e) { next(e); } }

  async verifyNumber(req: Request, res: Response, next: NextFunction) { try {
    const id = associateId(req), code = String(req.body?.code || "").trim();
    if (!/^\d{6}$/.test(code)) return res.status(400).json({ success: false, message: "Enter the 6-digit verification code." });
    const result = await verificationService.verify(id, "Associate", code, "whatsapp");
    const row: any = await WhatsappNotificationPreferenceModel.findOne({ associateId: id });
    if (!row || row.recipientE164 !== result.destination) return res.status(409).json({ success: false, message: "The verified number no longer matches your notification number." });
    row.verifiedAt = new Date();
    if (row.suppressionReason === "NUMBER_CHANGED") row.suppressionReason = "";
    row.audit.push({ action: "NUMBER_VERIFIED", actorId: id, actorRole: "Associate" });
    await row.save();
    res.json({ success: true, data: publicPreference(row) });
  } catch (e) { next(e); } }

  async updatePreferences(req: Request, res: Response, next: NextFunction) { try {
    const id = associateId(req), row: any = await WhatsappNotificationPreferenceModel.findOne({ associateId: id });
    if (!row?.verifiedAt) return res.status(409).json({ success: false, message: "Verify your WhatsApp number first." });
    if (row.adminSuspendedAt) return res.status(409).json({ success: false, message: "WhatsApp notifications are suspended by an administrator." });
    if (typeof req.body?.masterEnabled === "boolean") {
      if (req.body.masterEnabled) { row.consentAt ||= new Date(); row.withdrawnAt = null; if (row.suppressionReason === "USER_OPT_OUT") row.suppressionReason = ""; }
      else row.withdrawnAt = new Date();
      row.masterEnabled = req.body.masterEnabled;
    }
    for (const category of WHATSAPP_NOTIFICATION_CATEGORIES) if (typeof req.body?.categories?.[category] === "boolean") row.categories[category] = req.body.categories[category];
    row.audit.push({ action: "PREFERENCES_UPDATED", actorId: id, actorRole: "Associate", detail: { masterEnabled: row.masterEnabled, categories: row.categories } });
    await row.save();
    res.json({ success: true, data: publicPreference(row) });
  } catch (e) { next(e); } }

  async optOut(req: Request, res: Response, next: NextFunction) { try {
    const id = associateId(req), row: any = await WhatsappNotificationPreferenceModel.findOneAndUpdate({ associateId: id }, { $set: { masterEnabled: false, consentAt: null, withdrawnAt: new Date(), suppressionReason: "USER_OPT_OUT" }, $push: { audit: { action: "USER_OPT_OUT", actorId: id, actorRole: "Associate", at: new Date() } } }, { new: true });
    res.json({ success: true, data: publicPreference(row) });
  } catch (e) { next(e); } }

  async adminHealth(req: Request, res: Response, next: NextFunction) { try {
    requireAdmin(req);
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [preferences, deliveries, companies] = await Promise.all([
      WhatsappNotificationPreferenceModel.aggregate([{ $group: { _id: null, total: { $sum: 1 }, enabled: { $sum: { $cond: ["$masterEnabled", 1, 0] } }, verified: { $sum: { $cond: [{ $ne: ["$verifiedAt", null] }, 1, 0] } }, suppressed: { $sum: { $cond: [{ $ne: ["$suppressionReason", ""] }, 1, 0] } } } }]),
      WhatsappNotificationDeliveryModel.aggregate([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
      CompanyWhatsappConnectionModel.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]),
    ]);
    const config = centralWhatsappConfiguration();
    res.json({ success: true, data: { central: { configured: config.configured, webhookConfigured: config.webhookConfigured, graphVersion: config.graphVersion, phoneNumberId: config.phoneNumberId ? `…${config.phoneNumberId.slice(-4)}` : "", templates: Object.fromEntries(WHATSAPP_NOTIFICATION_CATEGORIES.map(key => [key, Boolean(process.env[`META_WHATSAPP_NOTIFICATION_TEMPLATE_${key}`] || process.env.META_WHATSAPP_NOTIFICATION_TEMPLATE)])) }, preferences: preferences[0] || { total: 0, enabled: 0, verified: 0, suppressed: 0 }, deliveries24h: Object.fromEntries(deliveries.map((x: any) => [x._id, x.count])), companyConnections: Object.fromEntries(companies.map((x: any) => [x._id, x.count])) } });
  } catch (e) { next(e); } }

  async adminPreferences(req: Request, res: Response, next: NextFunction) { try {
    requireAdmin(req); const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50))), skip = Math.max(0, Number(req.query.skip || 0));
    const [items, total] = await Promise.all([WhatsappNotificationPreferenceModel.find().populate("associateId", "name email phone").sort({ updatedAt: -1 }).skip(skip).limit(limit).lean(), WhatsappNotificationPreferenceModel.countDocuments()]);
    res.json({ success: true, data: { items, total } });
  } catch (e) { next(e); } }

  async adminDeliveries(req: Request, res: Response, next: NextFunction) { try {
    requireAdmin(req); const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50))), skip = Math.max(0, Number(req.query.skip || 0));
    const filter: any = req.query.status ? { status: String(req.query.status).toUpperCase() } : {};
    const [items, total] = await Promise.all([WhatsappNotificationDeliveryModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(), WhatsappNotificationDeliveryModel.countDocuments(filter)]);
    res.json({ success: true, data: { items, total } });
  } catch (e) { next(e); } }

  async retry(req: Request, res: Response, next: NextFunction) { try {
    requireAdmin(req); const row = await retryWhatsappNotification(String(req.params.id));
    if (!row) return res.status(404).json({ success: false, message: "Failed delivery not found." });
    res.json({ success: true, data: row });
  } catch (e) { next(e); } }

  async suspend(req: Request, res: Response, next: NextFunction) { try {
    requireAdmin(req); const suspended = Boolean(req.body?.suspended), id = String(req.params.associateId);
    const update: any = suspended ? { masterEnabled: false, suppressionReason: "ADMIN_SUSPENDED", adminSuspendedAt: new Date(), adminSuspendedBy: req.user?.id } : { suppressionReason: "", adminSuspendedAt: null, adminSuspendedBy: null };
    const row: any = await WhatsappNotificationPreferenceModel.findOneAndUpdate({ associateId: id }, { $set: update, $push: { audit: { action: suspended ? "ADMIN_SUSPENDED" : "ADMIN_UNSUSPENDED", actorId: req.user?.id, actorRole: "Admin", at: new Date() } } }, { new: true });
    if (!row) return res.status(404).json({ success: false, message: "Associate WhatsApp preference not found." });
    res.json({ success: true, data: publicPreference(row) });
  } catch (e) { next(e); } }
}
