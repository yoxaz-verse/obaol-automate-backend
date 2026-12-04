import crypto from "crypto";
import { CompanyWhatsappConnectionModel } from "../database/models/companyWhatsappConnection";
const graphVersion = () => String(process.env.META_GRAPH_API_VERSION || "v22.0");
const graph = (path: string) => `https://graph.facebook.com/${graphVersion()}/${path.replace(/^\//, "")}`;
const key = () => { const raw = String(process.env.WHATSAPP_CREDENTIAL_ENCRYPTION_KEY || process.env.MAIL_CREDENTIAL_ENCRYPTION_KEY || ""); if (!raw) throw new Error("WhatsApp credential encryption is not configured"); return crypto.createHash("sha256").update(raw).digest(); };
export const encryptWhatsappToken = (token: string) => { const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv("aes-256-gcm", key(), iv); const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]); return [iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), encrypted.toString("base64url")].join("."); };
const decryptWhatsappToken = (value: string) => { const [iv, tag, encrypted] = value.split("."); const decipher = crypto.createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64url")); decipher.setAuthTag(Buffer.from(tag, "base64url")); return Buffer.concat([decipher.update(Buffer.from(encrypted, "base64url")), decipher.final()]).toString("utf8"); };
const metaRequest = async (url: string, token: string, init: RequestInit = {}) => { const response = await fetch(url, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers || {}) } }); const json: any = await response.json().catch(() => ({})); if (!response.ok) throw Object.assign(new Error(json?.error?.message || "Meta rejected the request"), { code: String(json?.error?.code || "META_ERROR") }); return json; };
export const exchangeEmbeddedSignupCode = async (code: string) => { const params = new URLSearchParams({ client_id: String(process.env.META_APP_ID || ""), client_secret: String(process.env.META_APP_SECRET || ""), code }); const json = await metaRequest(`${graph("oauth/access_token")}?${params}`, ""); return String(json.access_token || ""); };
export const inspectWhatsappNumber = async (phoneNumberId: string, token: string) => metaRequest(`${graph(phoneNumberId)}?fields=display_phone_number,verified_name`, token);
export const subscribeWaba = async (wabaId: string, token: string) => metaRequest(graph(`${wabaId}/subscribed_apps`), token, { method: "POST" });
export const usableWhatsappConnection = async (companyId: unknown) => { const connection: any = await CompanyWhatsappConnectionModel.findOne({ companyId, status: "CONNECTED" }).select("+encryptedAccessToken"); if (!connection) throw Object.assign(new Error("Connect a company WhatsApp Business number in Settings first."), { statusCode: 409 }); return { connection, token: decryptWhatsappToken(connection.encryptedAccessToken) }; };
export const centralWhatsappConfiguration = () => {
  const phoneNumberId = String(process.env.META_WHATSAPP_NOTIFICATION_PHONE_NUMBER_ID || process.env.META_WHATSAPP_AUTH_PHONE_NUMBER_ID || "").trim();
  const token = String(process.env.META_WHATSAPP_NOTIFICATION_ACCESS_TOKEN || process.env.META_WHATSAPP_AUTH_ACCESS_TOKEN || "").trim();
  return { phoneNumberId, token, configured: Boolean(phoneNumberId && token), graphVersion: graphVersion(), webhookConfigured: Boolean(process.env.META_APP_SECRET && process.env.META_WEBHOOK_VERIFY_TOKEN) };
};
export const sendCentralWhatsappTemplate = async (input: { to: string; templateName: string; language: string; bodyParameters: string[]; buttonSuffix?: string }) => {
  const config = centralWhatsappConfiguration();
  if (!config.configured) throw Object.assign(new Error("Central WhatsApp notifications are not configured."), { code: "WHATSAPP_NOT_CONFIGURED", permanent: true });
  return sendWhatsappTemplate({ phoneNumberId: config.phoneNumberId, token: config.token, ...input });
};
export const uploadWhatsappPdf = async (phoneNumberId: string, token: string, pdf: Buffer, filename: string) => { const form = new FormData(); form.set("messaging_product", "whatsapp"); form.set("type", "application/pdf"); form.set("file", new Blob([new Uint8Array(pdf)], { type: "application/pdf" }), filename); const json = await metaRequest(graph(`${phoneNumberId}/media`), token, { method: "POST", body: form }); return String(json.id || ""); };
export const sendWhatsappTemplate = async (input: { phoneNumberId: string; token: string; to: string; templateName: string; language: string; bodyParameters: string[]; mediaId?: string; filename?: string; buttonSuffix?: string }) => { const components: any[] = []; if (input.mediaId) components.push({ type: "header", parameters: [{ type: "document", document: { id: input.mediaId, filename: input.filename } }] }); if (input.bodyParameters.length) components.push({ type: "body", parameters: input.bodyParameters.map(text => ({ type: "text", text })) }); if (input.buttonSuffix) components.push({ type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: input.buttonSuffix }] }); const json = await metaRequest(graph(`${input.phoneNumberId}/messages`), input.token, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messaging_product: "whatsapp", to: input.to.replace(/\D/g, ""), type: "template", template: { name: input.templateName, language: { code: input.language }, components } }) }); return String(json?.messages?.[0]?.id || ""); };
export const sendWhatsappAuthenticationOtp = async (to: string, code: string) => {
  const phoneNumberId = String(process.env.META_WHATSAPP_AUTH_PHONE_NUMBER_ID || "").trim();
  const token = String(process.env.META_WHATSAPP_AUTH_ACCESS_TOKEN || "").trim();
  const templateName = String(process.env.META_WHATSAPP_AUTH_TEMPLATE || "obaol_authentication_otp").trim();
  const language = String(process.env.META_WHATSAPP_AUTH_TEMPLATE_LANGUAGE || "en_US").trim();
  if (!phoneNumberId || !token) throw Object.assign(new Error("WhatsApp verification is temporarily unavailable."), { code: "WHATSAPP_AUTH_NOT_CONFIGURED" });
  const components = [
    { type: "body", parameters: [{ type: "text", text: code }] },
    { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: code }] },
  ];
  const json = await metaRequest(graph(`${phoneNumberId}/messages`), token, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to: to.replace(/\D/g, ""), type: "template", template: { name: templateName, language: { code: language }, components } }),
  });
  return String(json?.messages?.[0]?.id || "");
};
export const verifyMetaSignature = (rawBody: Buffer, signature: string) => { const secret = String(process.env.META_APP_SECRET || ""); if (!secret) return false; const expected = `sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`; return Boolean(signature && signature.length === expected.length && crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))); };
