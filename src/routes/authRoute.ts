// src/routes/authRoute.ts

import { Router } from "express";
import {
  authenticateUser,
  authenticateUnifiedUser,
  requestPasswordReset,
  completePasswordReset,
  logoutUser,
  registerAssociate,
  registerOperator,
  getRegisterOptions,
  getOperatorRegisterOptions,
  getRegisterCompanies,
  getRegisterDesignations,
  getRegisterCountries,
  getRegisterPincodes,
  getCompanyInterestsStatus,
  upsertCompanyInterests,
  authenticateGoogle,
  authenticateApple,
  getEmailStatus,
  identifyAuthEmail,
  startOnboarding,
  completeOnboarding,
} from "../services/authService";
import authenticateToken from "../middlewares/auth";
import {
  authLoginLimiter,
  authOnboardingLimiter,
  authRegisterLimiter,
  passwordResetLimiter,
  passkeyLimiter,
  gstLookupLimiter,
} from "../middlewares/rateLimiter";
import { lookupGstinHandler } from "../services/gstinLookupService";
import {
  deletePasskey,
  generatePasskeyAuthenticationOptions,
  generatePasskeyRegistrationOptions,
  listPasskeys,
  verifyPasskeyAuthentication,
  verifyPasskeyRegistration,
} from "../services/passkeyService";
import { changePassword, listSessions, revokeOtherSessions, revokeSession } from "../services/securityService";

const authRoute = Router();

authRoute.post("/", authLoginLimiter, authenticateUser);
authRoute.post("/unified/password", authLoginLimiter, authenticateUnifiedUser);
authRoute.post("/identify", authLoginLimiter, identifyAuthEmail);
authRoute.post("/register", authRegisterLimiter, registerAssociate);
authRoute.post("/google", authRegisterLimiter, authenticateGoogle);
authRoute.post("/apple", authRegisterLimiter, authenticateApple);
authRoute.get("/passkeys", authenticateToken, listPasskeys);
authRoute.post("/passkeys/registration/options", passkeyLimiter, authenticateToken, generatePasskeyRegistrationOptions);
authRoute.post("/passkeys/registration/verify", passkeyLimiter, authenticateToken, verifyPasskeyRegistration);
authRoute.post("/passkeys/authentication/options", passkeyLimiter, generatePasskeyAuthenticationOptions);
authRoute.post("/passkeys/authentication/verify", passkeyLimiter, verifyPasskeyAuthentication);
authRoute.delete("/passkeys/:credentialId", passkeyLimiter, authenticateToken, deletePasskey);
authRoute.get("/sessions", authenticateToken, listSessions);
authRoute.delete("/sessions/others", authenticateToken, revokeOtherSessions);
authRoute.delete("/sessions/:sessionId", authenticateToken, revokeSession);
authRoute.put("/password", passwordResetLimiter, authenticateToken, changePassword);
authRoute.get("/email-status", getEmailStatus);
authRoute.get("/register/options", getRegisterOptions);
authRoute.get("/register/companies", getRegisterCompanies);
authRoute.get("/register/designations", getRegisterDesignations);
authRoute.get("/register/countries", getRegisterCountries);
authRoute.get("/register/pincodes", getRegisterPincodes);
authRoute.post("/register/gstin/lookup", gstLookupLimiter, lookupGstinHandler);
authRoute.post("/operator/register", authRegisterLimiter, registerOperator);
authRoute.get("/operator/register/options", getOperatorRegisterOptions);
authRoute.post("/onboarding/start", authOnboardingLimiter, startOnboarding);
authRoute.post("/onboarding", authOnboardingLimiter, authenticateToken, completeOnboarding);
authRoute.get("/company-interests/status", authenticateToken, getCompanyInterestsStatus);
authRoute.put("/company-interests", authenticateToken, upsertCompanyInterests);
authRoute.post("/logout", authenticateToken, logoutUser);
authRoute.post("/forgot-password", passwordResetLimiter, requestPasswordReset);
authRoute.post("/reset-password", passwordResetLimiter, completePasswordReset);

export default authRoute;
