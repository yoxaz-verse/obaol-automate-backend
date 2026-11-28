import { Router } from "express";
import authenticateToken from "../../middlewares/auth";
import { authorizeRoles } from "../../middlewares/authorizeRoles";
import * as controller from "../../controllers/tradeScoreController";

const router = Router();
router.get("/public/:company", controller.getPublicTradeScore);
router.get("/me", authenticateToken, controller.getMyTradeScore);
router.get("/admin/overview", authenticateToken, authorizeRoles("Admin"), controller.getAdminOverview);
router.get("/admin/companies/:companyId", authenticateToken, authorizeRoles("Admin"), controller.getCompanyAdminDetail);
router.put("/admin/config/draft", authenticateToken, authorizeRoles("Admin"), controller.saveDraft);
router.post("/admin/config/publish", authenticateToken, authorizeRoles("Admin"), controller.publishDraft);
router.post("/admin/rebuild", authenticateToken, authorizeRoles("Admin"), controller.rebuildScores);
router.post("/admin/companies/:companyId/recalculate", authenticateToken, authorizeRoles("Admin"), controller.recalculateCompany);
router.post("/admin/companies/:companyId/adjustments", authenticateToken, authorizeRoles("Admin"), controller.createAdjustment);
router.post("/admin/adjustments/:adjustmentId/revoke", authenticateToken, authorizeRoles("Admin"), controller.revokeAdjustment);
router.put("/admin/rates/:variantRateId/review", authenticateToken, authorizeRoles("Admin"), controller.reviewRate);
export default router;
