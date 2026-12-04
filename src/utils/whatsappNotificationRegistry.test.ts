import { afterEach, describe, expect, it } from "vitest";
import { notificationWhatsappSpec } from "./whatsappNotificationRegistry";

describe("notificationWhatsappSpec", () => {
  afterEach(() => { delete process.env.META_WHATSAPP_NOTIFICATION_TEMPLATE; });
  it("maps important events and excludes unknown noise", () => {
    process.env.META_WHATSAPP_NOTIFICATION_TEMPLATE = "obaol_transaction";
    expect(notificationWhatsappSpec({ type: "TRIP_DISPATCHED", entityType: "ORDER", title: "Trip", message: "Dispatched" })?.category).toBe("LOGISTICS");
    expect(notificationWhatsappSpec({ type: "MARKETING", entityType: "SYSTEM", title: "Offer", message: "Sale" })).toBeNull();
  });
  it("redacts OTPs and secrets from template parameters", () => {
    process.env.META_WHATSAPP_NOTIFICATION_TEMPLATE = "obaol_transaction";
    const spec = notificationWhatsappSpec({ type: "PAYMENT_RECEIVED", entityType: "ORDER", title: "Payment", message: "OTP: 123456 access_token=abc123 paid in full" });
    expect(spec?.bodyParameters[1]).toContain("[redacted]");
    expect(spec?.bodyParameters[1]).not.toContain("123456");
    expect(spec?.bodyParameters[1]).not.toContain("abc123");
  });
});
