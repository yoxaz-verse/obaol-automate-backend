import mongoose from "mongoose";

const CompanyGovernanceAuditSchema = new mongoose.Schema({
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: "AssociateCompany", required: true, index: true },
  actorId: { type: mongoose.Schema.Types.ObjectId, ref: "Associate", default: null, index: true },
  targetId: { type: mongoose.Schema.Types.ObjectId, default: null },
  action: { type: String, required: true, index: true },
  details: { type: mongoose.Schema.Types.Mixed, default: {} },
}, { timestamps: true });
export const CompanyGovernanceAuditModel = mongoose.model("CompanyGovernanceAudit", CompanyGovernanceAuditSchema);
