import { Router } from "express";
import authenticateToken from "../../middlewares/auth";
import { asyncHandler } from "../../core/http/asyncHandler";
import { productBiddingController as controller } from "../../controllers/productBiddingController";

const router = Router();
router.use(authenticateToken);
router.get("/", asyncHandler(controller.list.bind(controller)));
router.get("/buyer-contacts", asyncHandler(controller.buyerContacts.bind(controller)));
router.post("/", asyncHandler(controller.create.bind(controller)));
router.patch("/:id", asyncHandler(controller.update.bind(controller)));
router.post("/:id/publish", asyncHandler(controller.publish.bind(controller)));
router.post("/:id/cancel", asyncHandler(controller.cancel.bind(controller)));
router.post("/:id/close", asyncHandler(controller.close.bind(controller)));
router.put("/:id/offer", asyncHandler(controller.submitOffer.bind(controller)));
router.delete("/:id/offer", asyncHandler(controller.withdrawOffer.bind(controller)));
router.post("/:id/award", asyncHandler(controller.award.bind(controller)));
router.post("/:id/confirm-enquiry", asyncHandler(controller.confirmEnquiry.bind(controller)));
export default router;
