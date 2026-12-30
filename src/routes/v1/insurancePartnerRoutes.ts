import { Router } from "express";
import { authorizeRoles } from "../../middlewares/authorizeRoles";
import authenticateToken from "../../middlewares/auth";
import { insurancePartnerController as c } from "../../controllers/insurancePartnerController";
import { asyncHandler } from "../../core/http/asyncHandler";
const router = Router(); router.use(authenticateToken, authorizeRoles("Admin"));
router.use((req, res, next) => {
  if (req.method === "GET" || req.method === "HEAD") return next();
  return res.status(403).json({ success: false, message: "This partner service is unavailable." });
});
router.get("/portfolio", c.getPortfolio.bind(c)); router.put("/portfolio", c.savePortfolio.bind(c)); router.post("/portfolio/submit", c.submitPortfolio.bind(c));
router.get("/approvals", asyncHandler(c.approvals.bind(c))); router.patch("/approvals/:id", asyncHandler(c.review.bind(c)));
router.get("/directory", c.directory.bind(c)); router.get("/directory/:id", c.detail.bind(c)); router.post("/directory/:id/requests", c.createRequest.bind(c));
router.get("/requests", c.requests.bind(c)); router.patch("/requests/:id/status", c.transition.bind(c));
export default router;
