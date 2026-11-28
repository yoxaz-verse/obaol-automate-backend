import mongoose from "mongoose";

const CompanyMembershipRequestSchema = new mongoose.Schema({
  requesterId: { type: mongoose.Schema.Types.ObjectId, ref: "Associate", required: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: "AssociateCompany", required: true, index: true },
  requestedRole: { type: String, enum: ["STAFF"], default: "STAFF" },
  status: { type: String, enum: ["PENDING", "APPROVED", "REJECTED", "CANCELLED", "ALLOCATED"], default: "PENDING", index: true },
  reviewedById: { type: mongoose.Schema.Types.ObjectId, default: null },
  reviewedByRole: { type: String, enum: ["SUPERVISOR", "MANAGER", "ADMIN", null], default: null },
  reviewNotes: { type: String, default: "" },
  reviewedAt: { type: Date, default: null },
  cancelledAt: { type: Date, default: null },
  allocatedAt: { type: Date, default: null },
}, { timestamps: true });

CompanyMembershipRequestSchema.index(
  { requesterId: 1 },
  { unique: true, partialFilterExpression: { status: { $in: ["PENDING", "APPROVED"] } } },
);
CompanyMembershipRequestSchema.index({ companyId: 1, status: 1, createdAt: -1 });

export const CompanyMembershipRequestModel = mongoose.model("CompanyMembershipRequest", CompanyMembershipRequestSchema);
