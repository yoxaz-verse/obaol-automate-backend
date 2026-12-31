// utils/mailer.ts

import nodemailer from "nodemailer";
import { t } from "./i18n";
import {
  AuthEmailTemplateType,
  getPublishedAuthEmailTemplate,
  renderAuthEmailTemplate,
} from "./authEmailTemplates";

type MailPurpose = "auth" | "notify" | "support";
type ApprovalEmailRole = "Associate" | "Operator" | "Associate Company";

const resolveSmtpSecure = (): boolean => {
  const raw = String(process.env.SMTP_SECURE || "").trim().toLowerCase();
  if (!raw) return false;
  return raw === "true" || raw === "1" || raw === "yes";
};

const resolveSmtpPort = (): number => {
  const parsed = Number(process.env.SMTP_PORT || 587);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 587;
};

const senderByPurpose = (purpose: MailPurpose) => {
  const authUser = String(process.env.SMTP_AUTH_USER || "").trim();
  const notifyUser = String(process.env.SMTP_NOTIFY_USER || "").trim();
  const supportUser = String(process.env.SMTP_SUPPORT_USER || "").trim();
  const authName = String(process.env.SMTP_AUTH_FROM_NAME || "OBAOL Verification").trim();
  const notifyName = String(process.env.SMTP_NOTIFY_FROM_NAME || "OBAOL Notifications").trim();
  const supportName = String(process.env.SMTP_SUPPORT_FROM_NAME || "OBAOL Support").trim();

  if (purpose === "auth") return { user: authUser, name: authName };
  if (purpose === "notify") return { user: notifyUser, name: notifyName };
  return { user: supportUser, name: supportName };
};

const transporterByPurpose = new Map<MailPurpose, nodemailer.Transporter>();

const getTransporter = (purpose: MailPurpose): nodemailer.Transporter => {
  const existing = transporterByPurpose.get(purpose);
  if (existing) return existing;

  const smtpHost = String(process.env.SMTP_HOST || "").trim();
  const smtpPassword = String(process.env.SMTP_AUTH_PASSWORD || "").trim();
  const { user } = senderByPurpose(purpose);

  if (!smtpHost || !smtpPassword || !user) {
    throw new Error(`SMTP configuration missing for purpose "${purpose}"`);
  }

  const created = nodemailer.createTransport({
    host: smtpHost,
    port: resolveSmtpPort(),
    secure: resolveSmtpSecure(),
    auth: {
      user,
      pass: smtpPassword,
    },
  });

  transporterByPurpose.set(purpose, created);
  return created;
};

export const verifySmtpTransport = async (purpose: MailPurpose = "auth") => {
  const transporter = getTransporter(purpose);
  if (typeof transporter.verify !== "function") return true;
  await transporter.verify();
  return true;
};

type EmailDeliveryOptions = Pick<nodemailer.SendMailOptions, "cc" | "attachments">;

export const tradeDocumentSender = () => senderByPurpose("notify").user;

const sendEmail = async (purpose: MailPurpose, payload: EmailDeliveryOptions & { toEmail: string; subject: string; textPart: string; htmlPart: string; fromNameOverride?: string }) => {
  const { user, name } = senderByPurpose(purpose);
  const transporter = getTransporter(purpose);
  const fromName = String(payload.fromNameOverride || name || "").trim();

  return transporter.sendMail({
    from: fromName ? `"${fromName}" <${user}>` : user,
    to: payload.toEmail,
    subject: payload.subject,
    text: payload.textPart,
    html: payload.htmlPart,
    cc: payload.cc,
    attachments: payload.attachments,
  });
};

const normalizeSignupRole = (userType?: string) => {
  const role = String(userType || "").trim().toLowerCase();
  if (role === "associate") return "Associate";
  if (role === "operator" || role === "team") return "Operator";
  return "Account";
};

const buildOtpHtml = (subject: string, code: string, roleLabel: string, lang: string) => {
  const expiryLine = "This code expires in 3 minutes.";
  const roleLine = roleLabel === "Account"
    ? "You requested an OTP to verify your email."
    : `You requested an OTP for ${roleLabel} signup.`;
  return `
  <div style="margin:0;padding:0;background-color:#0f1115;">
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background-color:#0f1115;padding:24px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" cellpadding="0" cellspacing="0" width="600" style="width:100%;max-width:600px;background:#141821;border-radius:24px;overflow:hidden;border:1px solid #202534;">
            <tr>
              <td style="padding:28px 28px 10px 28px;">
                <div style="font-family:Arial,Helvetica,sans-serif;font-weight:800;font-size:18px;letter-spacing:2px;color:#f59e0b;">
                  OBAOL
                </div>
              </td>
            </tr>
            <tr>
              <td style="padding:0 28px 24px 28px;">
                <div style="font-family:Arial,Helvetica,sans-serif;font-weight:700;font-size:20px;color:#f5f7fb;margin:0 0 8px 0;">
                  ${subject}
                </div>
                <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#cbd5e1;">
                  ${roleLine}
                </div>
              </td>
            </tr>
            <tr>
              <td align="center" style="padding:0 28px 24px 28px;">
                <table role="presentation" cellpadding="0" cellspacing="0" style="background:#0b0e14;border:1px solid #2b3444;border-radius:18px;min-width:260px;">
                  <tr>
                    <td style="padding:16px 22px;text-align:center;">
                      <div style="font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:26px;letter-spacing:6px;color:#fbbf24;font-weight:700;">
                        ${code}
                      </div>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding:0 28px 6px 28px;">
                <div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#94a3b8;line-height:1.6;">
                  ${expiryLine} Do not share this code with anyone.
                </div>
              </td>
            </tr>
            <tr>
              <td style="padding:18px 28px 26px 28px;border-top:1px solid #202534;">
                <div style="font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#64748b;line-height:1.6;">
                  If you didn’t request this email, you can safely ignore it.
                </div>
              </td>
            </tr>
          </table>
          <div style="font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#475569;margin-top:14px;">
            © OBAOL Trade Network
          </div>
        </td>
      </tr>
    </table>
  </div>
  `;
};

export async function sendOtpEmail(
  toEmail: string,
  code: string,
  lang: string = "en",
  userType?: string,
  authEmailType: AuthEmailTemplateType = "verification_otp"
) {
  console.log(`📧 Attempting to send OTP email to: ${toEmail} (Lang: ${lang})`);
  try {
    const roleLabel = normalizeSignupRole(userType);
    const template = await getPublishedAuthEmailTemplate(authEmailType);
    const rendered = renderAuthEmailTemplate(template, {
      code,
      roleLabel,
      expiresIn: "3 minutes",
      supportEmail: "info@support.obaol.com",
      appName: "OBAOL",
    });
    const subject = rendered.subject || (roleLabel === "Account" ? "OBAOL OTP Code" : `OBAOL ${roleLabel} Signup OTP`);
    const textPart =
      rendered.text ||
      (roleLabel === "Account"
        ? `Your OBAOL verification code is ${code}. This code expires in 3 minutes. Do not share this code.`
        : `Your OBAOL ${roleLabel} signup verification code is ${code}. This code expires in 3 minutes. Do not share this code.`);
    const htmlPart = rendered.html || buildOtpHtml(subject, code, roleLabel, lang);

    const result = await sendEmail("auth", {
      toEmail,
      subject,
      textPart,
      htmlPart,
      fromNameOverride: t("Obaol Verification", lang),
    });
    console.log("✅ Email sent successfully to:", toEmail, "MessageId:", result.messageId);
  } catch (error: any) {
    console.error(
      "❌ Failed to send SMTP email to:", toEmail,
      "Error:", error.message
    );
    throw new Error("Unable to send verification email. Please try again.");
  }
}

export async function sendAuthTemplateTestEmail(
  toEmail: string,
  templateType: AuthEmailTemplateType,
  content: { subject: string; html: string; text: string },
  context: { code?: string; roleLabel?: string; expiresIn?: string; supportEmail?: string; appName?: string } = {}
) {
  const rendered = renderAuthEmailTemplate(
    {
      templateType,
      subject: String(content.subject || ""),
      html: String(content.html || ""),
      text: String(content.text || ""),
      status: "draft",
      version: 1,
      updatedBy: null,
      updatedAt: new Date().toISOString(),
    },
    {
      code: String(context.code || "123456"),
      roleLabel: String(context.roleLabel || "Account"),
      expiresIn: String(context.expiresIn || "3 minutes"),
      supportEmail: String(context.supportEmail || "info@support.obaol.com"),
      appName: String(context.appName || "OBAOL"),
    }
  );

  return sendEmail("auth", {
    toEmail,
    subject: rendered.subject,
    textPart: rendered.text,
    htmlPart: rendered.html,
  });
}

export async function sendTradeDocumentEmail(
  toEmail: string,
  subject: string,
  htmlPart: string,
  textPart: string,
  deliveryOptions: EmailDeliveryOptions = {}
) {
  console.log(`📧 Sending trade document email to: ${toEmail}`);
  try {
    const result = await sendEmail("notify", {
      toEmail,
      subject,
      textPart,
      htmlPart,
      fromNameOverride: "OBAOL Trade Desk",
      ...deliveryOptions,
    });
    if (Array.isArray(result.accepted) && !result.accepted.some((email: string) => email.toLowerCase() === toEmail.toLowerCase())) {
      throw new Error("The recipient address was rejected.");
    }
    console.log("✅ Trade doc email sent. MessageId:", result.messageId);
    return result;
  } catch (error: any) {
    console.error(
      "❌ Failed to send trade document SMTP email to:",
      toEmail,
      "Error:", error.message
    );
    throw new Error(`Email sending failed: ${error.message}`);
  }
}

export async function sendReferralInvitationEmail(
  toEmail: string,
  subject: string,
  htmlPart: string,
  textPart: string
) {
  return sendEmail("notify", {
    toEmail,
    subject,
    textPart,
    htmlPart,
    fromNameOverride: "OBAOL Referrals",
  });
}

const escapeHtml = (value: string) =>
  String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const normalizeBaseUrl = () => String(process.env.BASE_URL || "http://localhost:3000").trim().replace(/\/+$/, "");

const buildApprovalHtml = (params: {
  brandName: string;
  roleLabel: ApprovalEmailRole;
  approvedName: string;
  accountEmail: string;
  loginUrl: string;
  supportEmail: string;
}) => {
  const safeBrand = escapeHtml(params.brandName);
  const safeRole = escapeHtml(params.roleLabel);
  const safeName = escapeHtml(params.approvedName);
  const safeEmail = escapeHtml(params.accountEmail);
  const safeLoginUrl = escapeHtml(params.loginUrl);
  const safeSupport = escapeHtml(params.supportEmail);

  return `
  <div style="margin:0;padding:0;background-color:#0f1115;">
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background-color:#0f1115;padding:24px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" cellpadding="0" cellspacing="0" width="600" style="width:100%;max-width:600px;background:#141821;border-radius:24px;overflow:hidden;border:1px solid #202534;">
            <tr>
              <td style="padding:28px 28px 10px 28px;">
                <div style="font-family:Arial,Helvetica,sans-serif;font-weight:800;font-size:18px;letter-spacing:2px;color:#f59e0b;">
                  ${safeBrand}
                </div>
              </td>
            </tr>
            <tr>
              <td style="padding:0 28px 20px 28px;">
                <div style="font-family:Arial,Helvetica,sans-serif;font-weight:700;font-size:22px;color:#f5f7fb;margin:0 0 10px 0;">
                  Your ${safeRole} profile has been approved
                </div>
                <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.7;color:#cbd5e1;">
                  ${safeName} has been approved on ${safeBrand}. You can now sign in and continue your work from the dashboard.
                </div>
              </td>
            </tr>
            <tr>
              <td style="padding:0 28px 18px 28px;">
                <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:#0b0e14;border:1px solid #2b3444;border-radius:16px;">
                  <tr>
                    <td style="padding:16px 18px;">
                      <div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#94a3b8;margin-bottom:6px;">Username / Email ID</div>
                      <div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;color:#f8fafc;font-weight:700;">${safeEmail}</div>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td align="center" style="padding:0 28px 24px 28px;">
                <a href="${safeLoginUrl}" style="display:inline-block;background:#f59e0b;color:#111827;text-decoration:none;font-family:Arial,Helvetica,sans-serif;font-weight:700;font-size:14px;padding:12px 22px;border-radius:12px;">
                  Check out and login
                </a>
              </td>
            </tr>
            <tr>
              <td style="padding:18px 28px 26px 28px;border-top:1px solid #202534;">
                <div style="font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#64748b;line-height:1.6;">
                  If you have trouble signing in, contact ${safeSupport}.
                </div>
              </td>
            </tr>
          </table>
          <div style="font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#475569;margin-top:14px;">
            © ${safeBrand}
          </div>
        </td>
      </tr>
    </table>
  </div>
  `;
};

export async function sendApprovalNotificationEmail(params: {
  toEmail: string;
  approvedName: string;
  accountEmail: string;
  roleLabel: ApprovalEmailRole;
  loginPath?: string;
}) {
  const brandName = "OBAOL Supreme";
  const supportEmail = "info@support.obaol.com";
  const baseUrl = normalizeBaseUrl();
  const loginPath = String(params.loginPath || "/auth").startsWith("/")
    ? String(params.loginPath || "/auth")
    : `/${params.loginPath}`;
  const loginUrl = `${baseUrl}${loginPath}`;
  const subject = `${brandName} ${params.roleLabel} approval confirmed`;
  const textPart = [
    `${params.approvedName} has been approved on ${brandName}.`,
    `Username / Email ID: ${params.accountEmail}`,
    `Check out and login: ${loginUrl}`,
    `Support: ${supportEmail}`,
  ].join("\n");

  try {
    const result = await sendEmail("notify", {
      toEmail: params.toEmail,
      subject,
      textPart,
      htmlPart: buildApprovalHtml({
        brandName,
        roleLabel: params.roleLabel,
        approvedName: params.approvedName,
        accountEmail: params.accountEmail,
        loginUrl,
        supportEmail,
      }),
      fromNameOverride: `${brandName} Notifications`,
    });
    console.log("✅ Approval notification email sent. MessageId:", result.messageId);
  } catch (error: any) {
    console.error("❌ Failed to send approval notification email to:", params.toEmail, "Error:", error.message);
    throw new Error(`Approval notification email failed: ${error.message}`);
  }
}

export async function sendCompanyRegistrationNoticeEmail(params: {
  toEmail: string;
  companyId: string;
  companyName: string;
  associateName: string;
  associateEmail: string;
  supportEmail?: string;
}) {
  const brandName = "OBAOL Supreme";
  const supportEmail = String(params.supportEmail || "info@support.obaol.com").trim();
  const safeBrand = escapeHtml(brandName);
  const safeCompanyName = escapeHtml(params.companyName);
  const safeAssociateName = escapeHtml(params.associateName);
  const safeAssociateEmail = escapeHtml(params.associateEmail);
  const safeCompanyId = escapeHtml(params.companyId);
  const safeSupportEmail = escapeHtml(supportEmail);
  const reviewSubject = `${params.associateName} registered ${params.companyName} on ${brandName}`;
  const reviewBody = [
    "Hello OBAOL Support,",
    "",
    "I would like to review or report this company registration:",
    `Company: ${params.companyName}`,
    `Company ID: ${params.companyId}`,
    `Registered by: ${params.associateName}`,
    `Associate email: ${params.associateEmail}`,
    "",
    "Please assist with this registration.",
  ].join("\n");
  const reviewUrl = `mailto:${supportEmail}?subject=${encodeURIComponent(reviewSubject)}&body=${encodeURIComponent(reviewBody)}`;
  const safeReviewUrl = escapeHtml(reviewUrl);
  const subject = reviewSubject;
  const textPart = [
    "Someone registered your company",
    "",
    `${params.associateName} (${params.associateEmail}) registered ${params.companyName} on ${brandName}.`,
    "Our team will review the submission. If you authorized this registration, no action is needed.",
    `If you do not recognize it or need a correction, contact ${supportEmail}.`,
    `Company ID: ${params.companyId}`,
    `Review registration: ${reviewUrl}`,
  ].join("\n");
  const htmlPart = `
  <div style="margin:0;padding:0;background-color:#0f1115;">
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background-color:#0f1115;padding:24px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" cellpadding="0" cellspacing="0" width="600" style="width:100%;max-width:600px;background:#141821;border-radius:24px;overflow:hidden;border:1px solid #202534;">
            <tr><td style="padding:28px 28px 10px;font-family:Arial,Helvetica,sans-serif;font-weight:800;font-size:18px;letter-spacing:2px;color:#f59e0b;">${safeBrand}</td></tr>
            <tr>
              <td style="padding:0 28px 20px;">
                <div style="font-family:Arial,Helvetica,sans-serif;font-weight:700;font-size:22px;color:#f5f7fb;margin:0 0 10px;">Someone registered your company</div>
                <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.7;color:#cbd5e1;">
                  <strong style="color:#f8fafc;">${safeAssociateName}</strong> (${safeAssociateEmail}) registered <strong style="color:#f8fafc;">${safeCompanyName}</strong> on ${safeBrand}. Our team will review the submission.
                </div>
              </td>
            </tr>
            <tr>
              <td style="padding:0 28px 18px;">
                <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:#0b0e14;border:1px solid #2b3444;border-radius:16px;">
                  <tr><td style="padding:16px 18px;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.7;color:#cbd5e1;">
                    <div><strong style="color:#94a3b8;">Company</strong><br>${safeCompanyName}</div>
                    <div style="margin-top:10px;"><strong style="color:#94a3b8;">Company ID</strong><br>${safeCompanyId}</div>
                  </td></tr>
                </table>
              </td>
            </tr>
            <tr><td style="padding:0 28px 18px;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.7;color:#cbd5e1;">If you authorized this registration, no action is needed. If you do not recognize it or need a correction, contact us.</td></tr>
            <tr><td align="center" style="padding:0 28px 24px;"><a href="${safeReviewUrl}" style="display:inline-block;background:#f59e0b;color:#111827;text-decoration:none;font-family:Arial,Helvetica,sans-serif;font-weight:700;font-size:14px;padding:12px 22px;border-radius:12px;">Review registration</a></td></tr>
            <tr><td style="padding:18px 28px 26px;border-top:1px solid #202534;font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#64748b;line-height:1.6;">Questions? Contact ${safeSupportEmail}.</td></tr>
          </table>
          <div style="font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#475569;margin-top:14px;">© ${safeBrand}</div>
        </td>
      </tr>
    </table>
  </div>`;

  try {
    const result = await sendEmail("notify", {
      toEmail: params.toEmail,
      subject,
      textPart,
      htmlPart,
      fromNameOverride: `${brandName} Notifications`,
    });
    console.log("✅ Company registration notice sent. MessageId:", result.messageId);
  } catch (error: any) {
    console.error("❌ Failed to send company registration notice to:", params.toEmail, "Error:", error.message);
    throw new Error(`Company registration notice failed: ${error.message}`);
  }
}

const buildOperationalHtml = (params: {
  brandName: string;
  title: string;
  moduleLabel: string;
  summary: string;
  reference?: string;
  dashboardUrl: string;
  supportEmail: string;
}) => {
  const safeBrand = escapeHtml(params.brandName);
  const safeTitle = escapeHtml(params.title);
  const safeModule = escapeHtml(params.moduleLabel);
  const safeSummary = escapeHtml(params.summary);
  const safeReference = escapeHtml(params.reference || "");
  const safeDashboardUrl = escapeHtml(params.dashboardUrl);
  const safeSupport = escapeHtml(params.supportEmail);

  return `
  <div style="margin:0;padding:0;background-color:#0f1115;">
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background-color:#0f1115;padding:24px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" cellpadding="0" cellspacing="0" width="600" style="width:100%;max-width:600px;background:#141821;border-radius:20px;overflow:hidden;border:1px solid #202534;">
            <tr>
              <td style="padding:26px 28px 8px 28px;">
                <div style="font-family:Arial,Helvetica,sans-serif;font-weight:800;font-size:16px;letter-spacing:2px;color:#f59e0b;">${safeBrand}</div>
              </td>
            </tr>
            <tr>
              <td style="padding:0 28px 20px 28px;">
                <div style="font-family:Arial,Helvetica,sans-serif;font-weight:700;font-size:21px;color:#f5f7fb;margin:0 0 10px 0;">${safeTitle}</div>
                <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.7;color:#cbd5e1;">${safeSummary}</div>
              </td>
            </tr>
            <tr>
              <td style="padding:0 28px 18px 28px;">
                <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:#0b0e14;border:1px solid #2b3444;border-radius:14px;">
                  <tr>
                    <td style="padding:14px 16px;">
                      <div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#94a3b8;margin-bottom:5px;">Module</div>
                      <div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#f8fafc;font-weight:700;">${safeModule}</div>
                      ${safeReference ? `<div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#94a3b8;margin-top:10px;">Reference: ${safeReference}</div>` : ""}
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td align="center" style="padding:0 28px 24px 28px;">
                <a href="${safeDashboardUrl}" style="display:inline-block;background:#f59e0b;color:#111827;text-decoration:none;font-family:Arial,Helvetica,sans-serif;font-weight:700;font-size:14px;padding:12px 22px;border-radius:12px;">Open dashboard</a>
              </td>
            </tr>
            <tr>
              <td style="padding:18px 28px 24px 28px;border-top:1px solid #202534;">
                <div style="font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#64748b;line-height:1.6;">Support: ${safeSupport}</div>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </div>
  `;
};

export async function sendOperationalNotificationEmail(params: {
  toEmail: string;
  title: string;
  moduleLabel: string;
  summary: string;
  route: string;
  reference?: string;
}) {
  const brandName = "OBAOL Supreme";
  const supportEmail = "info@support.obaol.com";
  const baseUrl = normalizeBaseUrl();
  const route = String(params.route || "/dashboard/notifications").startsWith("/")
    ? String(params.route || "/dashboard/notifications")
    : `/${params.route}`;
  const dashboardUrl = `${baseUrl}${route}`;
  const subject = `${brandName}: ${params.title}`;
  const textPart = [
    params.summary,
    `Module: ${params.moduleLabel}`,
    params.reference ? `Reference: ${params.reference}` : "",
    `Open dashboard: ${dashboardUrl}`,
    `Support: ${supportEmail}`,
  ].filter(Boolean).join("\n");

  try {
    const result = await sendEmail("notify", {
      toEmail: params.toEmail,
      subject,
      textPart,
      htmlPart: buildOperationalHtml({
        brandName,
        title: params.title,
        moduleLabel: params.moduleLabel,
        summary: params.summary,
        reference: params.reference,
        dashboardUrl,
        supportEmail,
      }),
      fromNameOverride: `${brandName} Notifications`,
    });
    console.log("✅ Operational notification email sent. MessageId:", result.messageId);
  } catch (error: any) {
    console.error("❌ Failed to send operational notification email to:", params.toEmail, "Error:", error.message);
    throw new Error(`Operational notification email failed: ${error.message}`);
  }
}
