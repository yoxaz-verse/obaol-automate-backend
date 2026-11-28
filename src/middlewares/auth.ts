// src/middlewares/authMiddleware.ts

import { JWT_SECRET } from "../config";
import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { AssociateModel } from "../database/models/associate";
import { OperatorModel } from "../database/models/operator";
import { AdminModel } from "../database/models/admin";
import { InventoryManagerModel } from "../database/models/inventoryManager";
import { CustomerSupportAgentModel } from "../database/models/customerSupportAgent";
import { AuthSessionModel } from "../database/models/authSession";
import { requireApprovedAssociateCompany } from "../utils/companyApprovalAccess";
import { generateJWTToken } from "../utils/tokenUtils";
import { getAuthCookieOptions } from "../utils/cookieOptions";
import { accountVerificationStatus } from "../utils/accountVerification";
import {
  PERSISTENT_SESSION_DURATION_MS,
  isPersistentSessionToken,
  shouldRenewPersistentSession,
} from "../utils/authSessionPolicy";

export interface DecodedToken {
  id: string;
  email: string;
  role: string;
  associateCompany?: string | null;
  sessionId?: string;
  persistent?: boolean;
  authStage?: "email_verification" | "account_verification";
  iat: number;
  exp: number;
}

declare global {
  namespace Express {
    interface Request {
      user?: DecodedToken;
    }
  }
}

const authenticateToken = async (req: Request, res: Response, next: NextFunction) => {
  // Prioritize HttpOnly cookie 'auth_token', fallback to 'token' or Authorization header
  const token = req.cookies.auth_token || req.cookies.token || req.headers.authorization?.split(" ")[1];

  if (!token) {
    const ua = String(req.headers["user-agent"] || "");
    const braveLike = /\bbrave\b/i.test(ua) || /\bchrom(e|ium)\b/i.test(ua);
    console.log("No token provided", {
      origin: String(req.headers.origin || ""),
      host: String(req.headers["x-forwarded-host"] || req.headers.host || ""),
      browserHint: braveLike ? "chromium-family" : "other",
    });
    return res.status(401).json({
      success: false,
      message: "Authentication failed: No token provided",
    });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET as string) as DecodedToken;
    if (decoded.authStage) {
      return res.status(401).json({
        success: false,
        code: "ACCOUNT_VERIFICATION_REQUIRED",
        message: "Please verify your email and WhatsApp number before continuing.",
      });
    }
    if (decoded.sessionId) {
      const session = await AuthSessionModel.findOne({ sessionId: decoded.sessionId, userId: decoded.id, role: decoded.role });
      if (!session || session.revokedAt || session.expiresAt <= new Date()) {
        return res.status(401).json({ success: false, message: "Authentication failed: Session expired or revoked" });
      }
      const persistent = isPersistentSessionToken(decoded);
      if (persistent && shouldRenewPersistentSession(decoded)) {
        const expiresAt = new Date(Date.now() + PERSISTENT_SESSION_DURATION_MS);
        const renewedToken = generateJWTToken(
          {
            _id: decoded.id,
            email: decoded.email,
            role: decoded.role,
            associateCompany: decoded.associateCompany,
          } as any,
          "30d",
          decoded.sessionId,
          true,
        );
        const host = String(req.headers["x-forwarded-host"] || req.headers.host || "");
        res.cookie(
          "auth_token",
          renewedToken,
          getAuthCookieOptions(host, PERSISTENT_SESSION_DURATION_MS),
        );
        session.expiresAt = expiresAt;
        session.persistent = true;
        session.lastActiveAt = new Date();
        await session.save();
      }
      const activeCutoff = new Date(Date.now() - 60 * 1000);
      if (!session.lastActiveAt || session.lastActiveAt < activeCutoff) {
        AuthSessionModel.updateOne({ _id: session._id }, { $set: { lastActiveAt: new Date() } }).catch(() => undefined);
      }
    }
    req.user = decoded;

    if (["associate", "operator", "team"].includes(String(decoded.role || "").toLowerCase())) {
      const model: any = String(decoded.role || "").toLowerCase() === "associate" ? AssociateModel : OperatorModel;
      const account: any = await model.findById(decoded.id).select("email phone associateCompany companyRole isActive isDeleted isEmailVerified isPhoneVerified createdAt").lean();
      if (!account || account.isDeleted || account.isActive === false) {
        return res.status(403).json({ success: false, code: "ACCOUNT_INACTIVE", message: "This account is inactive. Contact your company supervisor or OBAOL support." });
      }
      if (String(decoded.role || "").toLowerCase() === "associate") req.user.associateCompany = account.associateCompany ? String(account.associateCompany) : null;
      const originalPath = String(req.originalUrl || req.path || "");
      const isReadRequest = ["GET", "HEAD", "OPTIONS"].includes(req.method);
      const viewerWriteException = ["/logout", "/support", "/verification/"].some((part) => originalPath.includes(part));
      if (String(decoded.role || "").toLowerCase() === "associate" && account.companyRole === "VIEWER" && !isReadRequest && !viewerWriteException) {
        return res.status(403).json({ success: false, code: "COMPANY_READ_ONLY", message: "Your company role has read-only access." });
      }
      const verification = accountVerificationStatus(account, decoded.role);
      const allowedWhileRestricted = ["/verification/", "/verify-token", "/logout", "/profile", "/support"].some((part) => originalPath.includes(part));
      if (verification.verificationRequired && !allowedWhileRestricted) {
        return res.status(403).json({
          success: false,
          code: "ACCOUNT_VERIFICATION_REQUIRED",
          message: "Verify both your email and WhatsApp number to continue.",
          verification,
        });
      }
    }

    // Non-blocking presence update (throttled to 60s)
    const roleLower = String(decoded.role || "").toLowerCase();
    const now = new Date();
    const throttleCutoff = new Date(now.getTime() - 60 * 1000);
    const updateDoc = {
      $set: {
        lastSeenAt: now,
        presenceUpdatedAt: now,
        presenceSource: "AUTH_REQUEST",
      },
    };

    if (roleLower === "associate") {
      AssociateModel.updateOne(
        { _id: decoded.id, $or: [{ lastSeenAt: { $lt: throttleCutoff } }, { lastSeenAt: null }, { lastSeenAt: { $exists: false } }] },
        updateDoc
      ).catch((error: any) => {
        // eslint-disable-next-line no-console
        console.debug("Presence update skipped (associate):", error?.message || error);
      });
    } else if (roleLower === "operator" || roleLower === "team") {
      OperatorModel.updateOne(
        { _id: decoded.id, $or: [{ lastSeenAt: { $lt: throttleCutoff } }, { lastSeenAt: null }, { lastSeenAt: { $exists: false } }] },
        updateDoc
      ).catch((error: any) => {
        // eslint-disable-next-line no-console
        console.debug("Presence update skipped (operator):", error?.message || error);
      });
    } else if (roleLower === "admin") {
      AdminModel.updateOne(
        { _id: decoded.id, $or: [{ lastSeenAt: { $lt: throttleCutoff } }, { lastSeenAt: null }, { lastSeenAt: { $exists: false } }] },
        updateDoc
      ).catch((error: any) => console.debug("Presence update skipped (admin):", error?.message || error));
    } else if (roleLower === "inventorymanager" || roleLower === "inventory-manager") {
      InventoryManagerModel.updateOne(
        { _id: decoded.id, $or: [{ lastSeenAt: { $lt: throttleCutoff } }, { lastSeenAt: null }, { lastSeenAt: { $exists: false } }] },
        updateDoc
      ).catch((error: any) => console.debug("Presence update skipped (inventory manager):", error?.message || error));
    } else if (roleLower === "customersupport" || roleLower === "customer-support") {
      CustomerSupportAgentModel.updateOne(
        { _id: decoded.id, $or: [{ lastSeenAt: { $lt: throttleCutoff } }, { lastSeenAt: null }, { lastSeenAt: { $exists: false } }] },
        updateDoc
      ).catch((error: any) => console.debug("Presence update skipped (customer support):", error?.message || error));
    }

    return requireApprovedAssociateCompany(req, res, next);
  } catch (error: any) {
    console.log("Token verification failed:", error.message);
    return res.status(401).json({
      success: false,
      message: "Authentication failed: Invalid token",
    });
  }
};

export const optionallyAuthenticateToken = async (req: Request, res: Response, next: NextFunction) => {
  const token = req.cookies?.auth_token || req.cookies?.token || req.headers.authorization?.split(" ")[1];
  if (!token) return next();
  return authenticateToken(req, res, next);
};

export const authenticateEmailVerificationToken = async (req: Request, res: Response, next: NextFunction) => {
  const token = req.cookies.auth_token || req.cookies.token || req.headers.authorization?.split(" ")[1];
  if (!token) {
    return res.status(401).json({ success: false, message: "Email verification session is required." });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET as string) as DecodedToken;
    if (!decoded.authStage) {
      return authenticateToken(req, res, next);
    }
    if (!["email_verification", "account_verification"].includes(String(decoded.authStage))) {
      return res.status(401).json({ success: false, message: "Invalid email verification session." });
    }

    const role = String(decoded.role || "");
    const model: any = role === "Associate" ? AssociateModel : role === "Operator" ? OperatorModel : null;
    if (!model) {
      return res.status(401).json({ success: false, message: "Invalid email verification session." });
    }

    const user = await model.findById(decoded.id)
      .select("email authProvider isEmailVerified isPhoneVerified onboardingComplete isDeleted")
      .lean();
    const tokenEmail = String(decoded.email || "").trim().toLowerCase();
    const accountEmail = String(user?.email || "").trim().toLowerCase();
    const validDraft = Boolean(user)
      && tokenEmail === accountEmail
      && String(user?.authProvider || "LOCAL").toUpperCase() === "LOCAL"
      && !(user?.isEmailVerified === true && user?.isPhoneVerified === true)
      && user?.onboardingComplete !== true
      && user?.isDeleted !== true;
    if (!validDraft) {
      return res.status(401).json({ success: false, message: "Invalid or expired email verification session." });
    }

    req.user = decoded;
    return next();
  } catch {
    return res.status(401).json({ success: false, message: "Invalid or expired email verification session." });
  }
};

export default authenticateToken;
