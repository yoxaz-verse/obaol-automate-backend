import { deliverDevicePush } from "../../services/devicePushService";
import mongoose, { Schema } from "mongoose";
import { NotificationEntityType, NotificationType } from "../../constants/notificationTypes";

export interface INotification extends mongoose.Document {
  recipientUserId: mongoose.Types.ObjectId;
  recipientRole: string;
  type: NotificationType | string;
  title: string;
  message: string;
  entityType: NotificationEntityType | string;
  entityId: mongoose.Types.ObjectId | string;
  route: string;
  payload?: Record<string, any>;
  isRead: boolean;
  readAt?: Date | null;
  priority: "low" | "medium" | "high";
  categoryId?: mongoose.Types.ObjectId | null;
  categoryName?: string;
  createdByUserId?: mongoose.Types.ObjectId;
  createdAt?: Date;
  updatedAt?: Date;
}

const NotificationSchema = new Schema<INotification>(
  {
    recipientUserId: { type: Schema.Types.ObjectId, required: true, index: true },
    recipientRole: { type: String, required: true, index: true },
    type: { type: String, required: true, index: true },
    title: { type: String, required: true, trim: true },
    message: { type: String, required: true, trim: true },
    entityType: { type: String, required: true },
    entityId: { type: Schema.Types.Mixed, required: true, index: true },
    route: { type: String, required: true, trim: true },
    payload: { type: Schema.Types.Mixed, default: {} },
    isRead: { type: Boolean, default: false, index: true },
    readAt: { type: Date, default: null },
    priority: { type: String, enum: ["low", "medium", "high"], default: "medium" },
    categoryId: { type: Schema.Types.ObjectId, ref: "NotificationCategory", default: null, index: true },
    categoryName: { type: String, default: "", trim: true },
    createdByUserId: { type: Schema.Types.ObjectId, required: false, index: true },
  },
  { timestamps: true }
);

NotificationSchema.index({ recipientUserId: 1, isRead: 1, createdAt: -1 });
NotificationSchema.index({ recipientRole: 1, createdAt: -1 });
NotificationSchema.index({ recipientUserId: 1, recipientRole: 1, type: 1, createdAt: -1 });

const sendPush = (notification: INotification) => {
  void deliverDevicePush(notification).catch(() => console.warn("Device push dispatch failed"));
};

NotificationSchema.post("save", function (notification) {
  if (this.$locals.newNotification) sendPush(notification);
});
NotificationSchema.pre("save", function () {
  this.$locals.newNotification = this.isNew;
});
NotificationSchema.post("insertMany", function (notifications: INotification[]) {
  notifications.forEach(sendPush);
});

export const NotificationModel = mongoose.model<INotification>("Notification", NotificationSchema);
