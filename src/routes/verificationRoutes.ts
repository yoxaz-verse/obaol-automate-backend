// routes/verification.routes.ts

import authenticateToken, { authenticateEmailVerificationToken } from "../middlewares/auth";
import { otpLimiter } from "../middlewares/rateLimiter";
import {
  checkVerificationStatus,
  getStaffProfileVerification,
  sendOTP,
  verifyOTP,
  sendOtpForExistingEmail,
  verifyOtpForExistingEmail,
} from "../controllers/verificationController";
import express from "express";

const router = express.Router();

router.get("/staff-profile", authenticateToken, getStaffProfileVerification);
router.post("/send-otp", otpLimiter, authenticateEmailVerificationToken, sendOTP);
router.post("/verify-otp", otpLimiter, authenticateEmailVerificationToken, verifyOTP);
router.post("/status", authenticateEmailVerificationToken, checkVerificationStatus);
router.post("/send-otp-existing", otpLimiter, sendOtpForExistingEmail);
router.post("/verify-otp-existing", otpLimiter, verifyOtpForExistingEmail);

export default router;
