import { Router } from "express";
import authenticateToken from "../../middlewares/auth";
import { acceptCompanyInvitation, cancelCompanyInvitation, inspectCompanyInvitation, inviteCompanyMember, listCompanyMembers, transferCompanySupervision, updateCompanyBranding, updateCompanyMember } from "../../controllers/companyMemberController";

const router = Router();
router.get("/invitations/:token", inspectCompanyInvitation);
router.post("/invitations/:token/accept", acceptCompanyInvitation);
router.get("/members", authenticateToken, listCompanyMembers);
router.post("/members/invitations", authenticateToken, inviteCompanyMember);
router.delete("/members/invitations/:id", authenticateToken, cancelCompanyInvitation);
router.patch("/members/:id", authenticateToken, updateCompanyMember);
router.post("/supervisor-transfer", authenticateToken, transferCompanySupervision);
router.patch("/branding", authenticateToken, updateCompanyBranding);
export default router;
