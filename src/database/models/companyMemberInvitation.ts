import mongoose from "mongoose";

const CompanyMemberInvitationSchema = new mongoose.Schema({
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: "AssociateCompany", required: true, index: true },
  email: { type: String, required: true, lowercase: true, trim: true, index: true },
  intendedRole: { type: String, enum: ["MANAGER", "STAFF", "VIEWER"], required: true },
  invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Associate", required: true },
  tokenHash: { type: String, required: true, unique: true },
  status: { type: String, enum: ["PENDING", "ACCEPTED", "CANCELLED", "EXPIRED"], default: "PENDING", index: true },
  expiresAt: { type: Date, required: true, index: true },
  acceptedAt: { type: Date, default: null },
}, { timestamps: true });

CompanyMemberInvitationSchema.index({ companyId: 1, email: 1, status: 1 });
export const CompanyMemberInvitationModel = mongoose.model("CompanyMemberInvitation", CompanyMemberInvitationSchema);
