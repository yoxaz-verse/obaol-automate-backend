import { Router } from "express";
import authenticateToken from "../../middlewares/auth";
import { OperatorHierarchyController } from "../../controllers/operatorHierarchyController";

const router = Router();

router.get("/leadership/:operatorId", authenticateToken, OperatorHierarchyController.getLeadershipChain);
router.get("/team/:operatorId", authenticateToken, OperatorHierarchyController.getTeam);
router.get("/:operatorId/capabilities", authenticateToken, OperatorHierarchyController.getCapabilitySummary);
router.get("/:operatorId/overview", authenticateToken, OperatorHierarchyController.getOverview);
router.post("/referral/regenerate/:operatorId", authenticateToken, OperatorHierarchyController.regenerateReferral);

export default router;
