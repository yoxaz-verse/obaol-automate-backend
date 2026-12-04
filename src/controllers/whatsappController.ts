import { Request, Response, NextFunction } from "express";
import crypto from "crypto";
import { AssociateModel } from "../database/models/associate";
import { AssociateCompanyModel } from "../database/models/associateCompany";
import { CompanyWhatsappConnectionModel } from "../database/models/companyWhatsappConnection";
import { WhatsappDeliveryModel } from "../database/models/whatsappDelivery";
import { encryptWhatsappToken, exchangeEmbeddedSignupCode, inspectWhatsappNumber, subscribeWaba, usableWhatsappConnection, verifyMetaSignature } from "../services/whatsappService";
import { VerificationModel } from "../database/models/verification";
import { featureFlags } from "../config/featureFlags";
import { WhatsappNotificationDeliveryModel } from "../database/models/whatsappNotificationDelivery";
import { WhatsappNotificationPreferenceModel } from "../database/models/whatsappNotificationPreference";

const stateSecret = () => String(process.env.WHATSAPP_OAUTH_STATE_SECRET || process.env.MAIL_OAUTH_STATE_SECRET || process.env.JWT_SECRET || "");
const signState = (data: object) => { const body = Buffer.from(JSON.stringify(data)).toString("base64url"); return `${body}.${crypto.createHmac("sha256", stateSecret()).update(body).digest("base64url")}`; };
const verifyState = (value: string) => { const [body, signature] = value.split("."), expected = crypto.createHmac("sha256", stateSecret()).update(body).digest("base64url"); if (!signature || signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) throw new Error("Invalid WhatsApp signup state"); const data = JSON.parse(Buffer.from(body, "base64url").toString("utf8")); if (Number(data.exp || 0) < Date.now()) throw new Error("WhatsApp signup state expired"); return data; };
const companyForUser = async (req: Request) => {
  const role = String(req.user?.role || "").toLowerCase();
  if (role === "admin") {
    const companyId = String(req.body?.companyId || req.query?.companyId || "").trim();
    if (!companyId) throw Object.assign(new Error("Select an associate company to manage."), { statusCode: 400 });
    const company: any = await AssociateCompanyModel.findOne({ _id: companyId, registrationStatus: "APPROVED", isDeleted: { $ne: true } }).select("_id name").lean();
    if (!company) throw Object.assign(new Error("Approved associate company not found."), { statusCode: 404 });
    return company;
  }
  if (role !== "associate" || !featureFlags.associateWhatsappIntegration) {
    throw Object.assign(new Error("WhatsApp integration is currently available to administrators only."), { statusCode: 403 });
  }
  const associate: any = await AssociateModel.findById(req.user?.id).select("associateCompany").lean();
  const company: any = associate?.associateCompany ? await AssociateCompanyModel.findOne({ _id: associate.associateCompany, registrationStatus: "APPROVED", isDeleted: { $ne: true } }).select("_id name").lean() : null;
  if (!company) throw Object.assign(new Error("A verified company account is required."), { statusCode: 403 });
  return company;
};
const publicConnection = (row: any) => row ? ({ wabaId: row.wabaId, phoneNumberId: row.phoneNumberId, displayPhoneNumber: row.displayPhoneNumber, verifiedName: row.verifiedName, status: row.status, connectedAt: row.createdAt, lastSuccessfulUseAt: row.lastSuccessfulUseAt, lastWebhookAt: row.lastWebhookAt, lastErrorAt: row.lastErrorAt, reconnectRequired: row.status === "RECONNECT_REQUIRED" }) : null;
export class WhatsappController {
  async status(req: Request, res: Response, next: NextFunction) { try { const company = await companyForUser(req), row: any = await CompanyWhatsappConnectionModel.findOne({ companyId: company._id, status: { $ne: "DISCONNECTED" } }).lean(); res.json({ success: true, data: publicConnection(row) }); } catch (e) { next(e); } }
  async signup(req: Request, res: Response, next: NextFunction) { try { const company = await companyForUser(req); if (!process.env.META_APP_ID || !process.env.META_EMBEDDED_SIGNUP_CONFIG_ID || !stateSecret()) return res.status(503).json({ success: false, message: "WhatsApp Embedded Signup is not configured by OBAOL." }); res.json({ success: true, data: { appId: process.env.META_APP_ID, configId: process.env.META_EMBEDDED_SIGNUP_CONFIG_ID, graphVersion: String(process.env.META_GRAPH_API_VERSION || "v22.0"), state: signState({ companyId: String(company._id), userId: String(req.user?.id), exp: Date.now() + 10 * 60 * 1000 }) } }); } catch (e) { next(e); } }
  async complete(req: Request, res: Response, next: NextFunction) { try { const company = await companyForUser(req), state = verifyState(String(req.body?.state || "")); if (String(state.companyId) !== String(company._id) || String(state.userId) !== String(req.user?.id)) return res.status(403).json({ success: false, message: "This WhatsApp signup belongs to another account." }); const code = String(req.body?.code || ""), wabaId = String(req.body?.wabaId || ""), phoneNumberId = String(req.body?.phoneNumberId || ""); if (!code || !/^\d+$/.test(wabaId) || !/^\d+$/.test(phoneNumberId)) return res.status(400).json({ success: false, message: "Meta did not return a complete WhatsApp Business selection." }); const token = await exchangeEmbeddedSignupCode(code), profile: any = await inspectWhatsappNumber(phoneNumberId, token); await subscribeWaba(wabaId, token); const row: any = await CompanyWhatsappConnectionModel.findOneAndUpdate({ companyId: company._id }, { wabaId, phoneNumberId, displayPhoneNumber: String(profile.display_phone_number || ""), verifiedName: String(profile.verified_name || company.name || ""), encryptedAccessToken: encryptWhatsappToken(token), status: "CONNECTED", connectedBy: req.user?.id, disconnectedAt: null, lastErrorAt: null, lastErrorCode: "" }, { upsert: true, new: true, runValidators: true }); res.json({ success: true, data: publicConnection(row) }); } catch (e) { next(e); } }
  async test(req: Request, res: Response, next: NextFunction) { try { const company = await companyForUser(req), { connection, token } = await usableWhatsappConnection(company._id); const profile: any = await inspectWhatsappNumber(connection.phoneNumberId, token); connection.displayPhoneNumber = profile.display_phone_number || connection.displayPhoneNumber; connection.verifiedName = profile.verified_name || connection.verifiedName; connection.lastSuccessfulUseAt = new Date(); await connection.save(); res.json({ success: true, data: publicConnection(connection) }); } catch (e) { next(e); } }
  async disconnect(req: Request, res: Response, next: NextFunction) { try { const company = await companyForUser(req); await CompanyWhatsappConnectionModel.updateOne({ companyId: company._id }, { $set: { status: "DISCONNECTED", disconnectedAt: new Date() }, $unset: { encryptedAccessToken: 1 } }); res.json({ success: true, data: null }); } catch (e) { next(e); } }
  verifyWebhook(req: Request, res: Response) { if (String(req.query["hub.mode"] || "") === "subscribe" && String(req.query["hub.verify_token"] || "") === String(process.env.META_WEBHOOK_VERIFY_TOKEN || "")) return res.status(200).send(String(req.query["hub.challenge"] || "")); return res.sendStatus(403); }
  async webhook(req: Request, res: Response) {
    const raw = (req as any).rawBody as Buffer;
    if (!raw || !verifyMetaSignature(raw, String(req.headers["x-hub-signature-256"] || ""))) return res.sendStatus(401);
    res.sendStatus(200);
    try {
      const entries = Array.isArray(req.body?.entry) ? req.body.entry : [];
      for (const entry of entries) for (const change of (entry.changes || [])) {
        for (const message of (change.value?.messages || [])) {
          const text = String(message.text?.body || message.button?.text || "").trim().toUpperCase();
          if (!["STOP", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"].includes(text)) continue;
          const number = `+${String(message.from || "").replace(/\D/g, "")}`;
          await WhatsappNotificationPreferenceModel.updateMany({ recipientE164: number }, { $set: { masterEnabled: false, consentAt: null, withdrawnAt: new Date(), suppressionReason: "USER_OPT_OUT" }, $push: { audit: { action: "INBOUND_OPT_OUT", actorRole: "Associate", detail: { keyword: text }, at: new Date() } } });
        }
        for (const status of (change.value?.statuses || [])) {
          const id = String(status.id || ""); if (!id) continue;
          const next = String(status.status || "").toUpperCase();
          const rank: Record<string, number> = { QUEUED: 0, SENDING: 1, RETRYING: 1, SENT: 2, DELIVERED: 3, READ: 4, FAILED: 5 };
          if (!(next in rank)) continue;
          const failureCode = String(status.errors?.[0]?.code || "META_DELIVERY_FAILED");
          const failureMessage = String(status.errors?.[0]?.title || status.errors?.[0]?.message || "WhatsApp delivery failed").slice(0, 300);
          const at = new Date(Number(status.timestamp || 0) * 1000 || Date.now());
          const authVerification: any = await VerificationModel.findOne({ metaMessageId: id });
          if (authVerification) { authVerification.deliveryStatus = next; if (next === "FAILED") { authVerification.deliveryFailureCode = failureCode; authVerification.deliveryFailureMessage = failureMessage; } await authVerification.save(); continue; }
          const notificationDelivery: any = await WhatsappNotificationDeliveryModel.findOne({ metaMessageId: id });
          if (notificationDelivery) {
            if (next === "FAILED" || rank[next] >= (rank[String(notificationDelivery.status)] ?? -1)) {
              notificationDelivery.status = next;
              if (next === "SENT") notificationDelivery.sentAt ||= at;
              if (next === "DELIVERED") notificationDelivery.deliveredAt ||= at;
              if (next === "READ") notificationDelivery.readAt ||= at;
              if (next === "FAILED") { notificationDelivery.failedAt ||= at; notificationDelivery.failureCode = failureCode; notificationDelivery.failureMessage = failureMessage; }
              await notificationDelivery.save();
            }
            continue;
          }
          const delivery: any = await WhatsappDeliveryModel.findOne({ metaMessageId: id });
          if (!delivery || (next !== "FAILED" && rank[next] < (rank[String(delivery.status)] ?? -1))) continue;
          delivery.status = next;
          if (next === "SENT") delivery.sentAt ||= at; if (next === "DELIVERED") delivery.deliveredAt ||= at; if (next === "READ") delivery.readAt ||= at;
          if (next === "FAILED") { delivery.failedAt ||= at; delivery.failureCode = failureCode; delivery.failureMessage = failureMessage; }
          await delivery.save(); await CompanyWhatsappConnectionModel.updateOne({ companyId: delivery.companyId }, { $set: { lastWebhookAt: new Date() } });
        }
      }
    } catch (error) { console.warn("WhatsApp webhook processing failed", error instanceof Error ? error.message : "unknown error"); }
  }
}
