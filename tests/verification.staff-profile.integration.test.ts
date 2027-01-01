import request from "supertest";
import { vi } from "vitest";
import app from "../src/app";
import { featureFlags } from "../src/config/featureFlags";
import { sendWhatsappAuthenticationOtp } from "../src/services/whatsappService";
import { generateJWTToken } from "../src/utils/tokenUtils";
import { createAdmin, createCustomerSupportAgent } from "./helpers/authFixtures";

vi.mock("../src/services/whatsappService", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/services/whatsappService")>(),
  sendWhatsappAuthenticationOtp: vi.fn().mockResolvedValue("profile-whatsapp-message"),
}));

const api = request(app);

describe("Staff profile WhatsApp verification", () => {
  it.each([
    ["Admin", createAdmin, ""],
    ["CustomerSupport", createCustomerSupportAgent, "+919999000099"],
  ] as const)("verifies the WhatsApp number for %s", async (role, createAccount, registeredPhone) => {
    const previousFlag = featureFlags.whatsappOtpVerification;
    featureFlags.whatsappOtpVerification = true;
    try {
      const account = await createAccount();
      const token = generateJWTToken({ _id: account._id, email: account.email, role } as any, "2h");
      const cookie = `auth_token=${token}`;
      const path = "/api/v1/web/verification";
      const phone = registeredPhone || "+919999000003";

      const sent = await api.post(`${path}/send-otp`).set("Cookie", cookie)
        .send({ method: "whatsapp", ...(registeredPhone ? {} : { phone }) });
      expect(sent.status).toBe(200);
      expect(sendWhatsappAuthenticationOtp).toHaveBeenLastCalledWith(phone, expect.stringMatching(/^\d{6}$/));

      const pending = await api.get(`${path}/staff-profile`).set("Cookie", cookie);
      expect(pending.body.data).toMatchObject({ phone: registeredPhone, isPhoneVerified: false });

      const code = vi.mocked(sendWhatsappAuthenticationOtp).mock.lastCall?.[1];
      const verified = await api.post(`${path}/verify-otp`).set("Cookie", cookie)
        .send({ method: "whatsapp", code });
      expect(verified.status).toBe(200);
      expect(verified.headers["set-cookie"]).toBeUndefined();

      const profile = await api.get(`${path}/staff-profile`).set("Cookie", cookie);
      expect(profile.body.data).toMatchObject({ phone, isPhoneVerified: true });
    } finally {
      featureFlags.whatsappOtpVerification = previousFlag;
    }
  });
});
