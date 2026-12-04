import { WHATSAPP_NOTIFICATION_CATEGORIES } from "../database/models/whatsappNotificationPreference";

export type WhatsappNotificationCategory = typeof WHATSAPP_NOTIFICATION_CATEGORIES[number];

const categoryFor = (type: string, entityType: string): WhatsappNotificationCategory | null => {
  const key = `${type} ${entityType}`.toUpperCase();
  if (/SECURITY|AUTH|LOGIN|PASSWORD|VERIFICATION|ACCOUNT/.test(key)) return "SECURITY";
  if (/PAYMENT|INVOICE|FINANCE|RATE|QUOTATION|QUOTE/.test(key)) return "PAYMENTS";
  if (/SHIPMENT|TRANSPORT|TRIP|DISPATCH|DELIVERY|FREIGHT|WAREHOUSE/.test(key)) return "LOGISTICS";
  if (/DOCUMENT|SIGNATURE|CERTIFICATE/.test(key)) return "DOCUMENTS";
  if (/INQUIRY|ENQUIRY|ORDER|BID|OFFER|APPROVAL|INVENTORY|TRADE/.test(key)) return "TRADE";
  return null;
};

const envKey = (category: WhatsappNotificationCategory) => `META_WHATSAPP_NOTIFICATION_TEMPLATE_${category}`;

export const notificationWhatsappSpec = (input: { type: string; entityType: string; title: string; message: string; route?: string }) => {
  const category = categoryFor(input.type, input.entityType);
  if (!category) return null;
  const templateName = String(process.env[envKey(category)] || process.env.META_WHATSAPP_NOTIFICATION_TEMPLATE || "").trim();
  if (!templateName) return null;
  const clean = (value: unknown, limit: number) => String(value || "")
    .replace(/\b(?:otp|password|passcode|secret|access[_ -]?token|api[_ -]?key)\s*[:=]\s*\S+/gi, "[redacted]")
    .replace(/\b\d{6}\b/g, "[redacted]")
    .replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, limit);
  const route = String(input.route || "").trim();
  return {
    category,
    templateName,
    language: String(process.env.META_WHATSAPP_NOTIFICATION_TEMPLATE_LANGUAGE || "en_US").trim(),
    bodyParameters: [clean(input.title, 120), clean(input.message, 900)],
    buttonSuffix: route.startsWith("/dashboard/") ? route.replace(/^\//, "") : "dashboard/notifications",
  };
};

export const whatsappNotificationCategories = [...WHATSAPP_NOTIFICATION_CATEGORIES];
