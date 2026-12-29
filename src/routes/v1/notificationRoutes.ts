import mongoose from "mongoose";
import { PushDevice } from "../../services/devicePushService";
import { Router } from "express";
import authenticateToken from "../../middlewares/auth";
import { authorizeRoles } from "../../middlewares/authorizeRoles";
import { notificationController } from "../../controllers/notificationController";

const router = Router();

router.use(authenticateToken);

router.post("/push-device", async (req, res, next) => {
  const userId = req.user?.id;
  const sessionId = req.user?.sessionId;
  const role = String(req.user?.role || "").toLowerCase().replace(/[_-]/g, "");
  const { token, enabled } = req.body || {};
  if (!userId || !mongoose.isValidObjectId(userId) || !role || !sessionId) return res.sendStatus(401);
  if (typeof token !== "string" || !/^[A-Za-z0-9:_-]{20,4096}$/.test(token) || typeof enabled !== "boolean") {
    return res.sendStatus(400);
  }
  try {
    if (enabled) {
      if (!process.env.FCM_PROJECT_ID) return res.sendStatus(503);
      await PushDevice.updateOne({ token }, {
        $set: { userId, role, sessionId, expiresAt: new Date(Date.now() + 30 * 86400000) },
      }, { upsert: true });
    } else {
      await PushDevice.deleteOne({ token, userId });
    }
    return res.sendStatus(204);
  } catch (error) {
    return next(error);
  }
});

router.get("/", notificationController.list.bind(notificationController));
router.get("/stream", notificationController.stream.bind(notificationController));
router.get("/unread-count", notificationController.unreadCount.bind(notificationController));
router.get("/unread-summary", notificationController.unreadSummary.bind(notificationController));
router.get("/support-participants", authorizeRoles("Admin", "CustomerSupport"), notificationController.supportParticipants.bind(notificationController));
router.post("/broadcast", authorizeRoles("Admin", "CustomerSupport"), notificationController.broadcast.bind(notificationController));
router.patch("/mark-section-read", notificationController.markSectionRead.bind(notificationController));
router.patch("/:id/read", notificationController.markRead.bind(notificationController));
router.patch("/read-all", notificationController.markAllRead.bind(notificationController));

export default router;
