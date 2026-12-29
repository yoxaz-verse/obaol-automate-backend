import { GoogleAuth } from "google-auth-library";
import mongoose, { Schema } from "mongoose";
import { AuthSessionModel } from "../database/models/authSession";
import type { INotification } from "../database/models/notification";

export const PushDevice = mongoose.model("PushDevice", new Schema({
  token: { type: String, required: true, unique: true },
  userId: { type: Schema.Types.ObjectId, required: true, index: true },
  sessionId: { type: String, required: true },
  role: { type: String, required: true },
  expiresAt: { type: Date, required: true, expires: 0 },
}));

const auth = new GoogleAuth({
  scopes: ["https://www.googleapis.com/auth/firebase.messaging"],
});

export async function deliverDevicePush(notification: INotification) {
  const project = process.env.FCM_PROJECT_ID;
  if (!project) return;
  const devices = await PushDevice.find({
    userId: notification.recipientUserId,
    role: notification.recipientRole.toLowerCase().replace(/[_-]/g, ""),
    expiresAt: { $gt: new Date() },
  }).lean();
  if (!devices.length) return;
  const sessions = await AuthSessionModel.find({
    sessionId: { $in: devices.map((device) => device.sessionId) },
    userId: notification.recipientUserId,
    revokedAt: null,
    expiresAt: { $gt: new Date() },
  }).distinct("sessionId");
  const active = new Set(sessions);
  if (!active.size) return;
  const client = await auth.getClient();
  await Promise.all(devices.filter((device) => active.has(device.sessionId)).map(async (device) => {
    try {
      await client.request({
        url: `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(project)}/messages:send`,
        method: "POST",
        timeout: 8000,
        data: {
          message: {
            token: device.token,
            notification: {
              title: "OBAOL Supreme",
              body: "You have a new workspace update.",
            },
            data: {
              notificationId: String(notification._id),
              route: notification.route.startsWith("/dashboard/") && !notification.route.includes("\\")
                ? notification.route
                : "/dashboard/notifications",
            },
            android: { ttl: "3600s" },
            apns: { headers: { "apns-expiration": String(Math.floor(Date.now() / 1000) + 3600) } },
          },
        },
      });
    } catch (error) {
      const failure = error as { response?: { status?: number; data?: { error?: { details?: { errorCode?: string }[] } } } };
      if (failure.response?.data?.error?.details?.some((detail) => detail.errorCode === "UNREGISTERED")) {
        await PushDevice.deleteOne({ _id: device._id, userId: device.userId, expiresAt: device.expiresAt });
      } else {
        console.warn("Device push delivery failed", failure.response?.status || "network");
      }
    }
  }));
}
