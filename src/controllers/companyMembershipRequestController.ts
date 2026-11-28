import { Request, Response, NextFunction } from "express";
import mongoose from "mongoose";
import { AssociateModel } from "../database/models/associate";
import { AssociateCompanyModel } from "../database/models/associateCompany";
import { CompanyMembershipRequestModel } from "../database/models/companyMembershipRequest";
import { CompanyGovernanceAuditModel } from "../database/models/companyGovernanceAudit";
import { requireCompanyPermission } from "../utils/companyRoles";
import { finalizeApprovedCompanyMembership } from "../services/companyMembershipRequestService";
import { sendOperationalNotificationEmail } from "../utils/mailer";

const fail = (res: Response, status: number, message: string) => res.status(status).json({ success: false, message });
const isAdmin = (req: Request) => String(req.user?.role || "").toLowerCase() === "admin";

const requestQuery = () => CompanyMembershipRequestModel.find()
  .populate("requesterId", "name email phone registrationStatus isActive associateCompany")
  .populate("companyId", "name email logo");

export async function getMyMembershipRequest(req: Request, res: Response, next: NextFunction) {
  try {
    const row = await CompanyMembershipRequestModel.findOne({ requesterId: req.user?.id }).sort({ createdAt: -1 })
      .populate("companyId", "name email logo").lean();
    return res.json({ success: true, data: row || null });
  } catch (error) { next(error); }
}

export async function createMyMembershipRequest(req: Request, res: Response, next: NextFunction) {
  try {
    const associate: any = await AssociateModel.findById(req.user?.id).select("associateCompany registrationStatus isActive isDeleted").lean();
    if (!associate || associate.isDeleted || !associate.isActive || associate.registrationStatus !== "APPROVED") return fail(res, 403, "An approved Associate account is required.");
    if (associate.associateCompany) return fail(res, 409, "Your account already belongs to a company.");
    const company: any = await AssociateCompanyModel.findOne({ _id: req.body?.companyId, registrationStatus: "APPROVED", isApproved: true, isDeleted: { $ne: true } }).select("_id name").lean();
    if (!company) return fail(res, 404, "Choose an approved company.");
    const active = await CompanyMembershipRequestModel.findOne({ requesterId: associate._id, status: { $in: ["PENDING", "APPROVED"] } }).lean();
    if (active) return fail(res, 409, "You already have an active company request.");
    const row: any = await CompanyMembershipRequestModel.create({ requesterId: associate._id, companyId: company._id, requestedRole: "STAFF" });
    await CompanyGovernanceAuditModel.create({ companyId: company._id, actorId: associate._id, targetId: row._id, action: "MEMBERSHIP_REQUEST_CREATED", details: { requestedRole: "STAFF" } });
    const companyWithSupervisor: any = await AssociateCompanyModel.findById(company._id).select("supervisor").lean();
    const approvers: any[] = await AssociateModel.find({ associateCompany: company._id, isActive: true, isDeleted: { $ne: true }, $or: [{ _id: companyWithSupervisor?.supervisor }, { companyRole: "MANAGER" }] }).select("email").lean();
    await Promise.allSettled(approvers.filter((item) => item.email).map((item) => sendOperationalNotificationEmail({
      toEmail: item.email, title: "New company membership request", moduleLabel: "Company members",
      summary: `An approved Associate requested allocation to ${company.name}.`, route: "/dashboard/company", reference: "Requested role: STAFF",
    })));
    return res.status(201).json({ success: true, data: row });
  } catch (error: any) {
    if (error?.code === 11000) return fail(res, 409, "You already have an active company request.");
    next(error);
  }
}

export async function cancelMyMembershipRequest(req: Request, res: Response, next: NextFunction) {
  try {
    const row: any = await CompanyMembershipRequestModel.findOneAndUpdate(
      { _id: req.params.id, requesterId: req.user?.id, status: "PENDING" },
      { $set: { status: "CANCELLED", cancelledAt: new Date() } }, { new: true },
    ).lean();
    if (!row) return fail(res, 409, "Only your pending company request can be cancelled.");
    await CompanyGovernanceAuditModel.create({ companyId: row.companyId, actorId: req.user?.id, targetId: row._id, action: "MEMBERSHIP_REQUEST_CANCELLED" });
    return res.json({ success: true, data: row });
  } catch (error) { next(error); }
}

export async function listCompanyMembershipRequests(req: Request, res: Response, next: NextFunction) {
  try {
    const actor = await requireCompanyPermission(String(req.user?.id || ""), "company:members");
    const rows = await requestQuery().where({ companyId: actor.company._id, status: String(req.query.status || "PENDING").toUpperCase() }).sort({ createdAt: 1 }).lean();
    return res.json({ success: true, data: rows });
  } catch (error) { next(error); }
}

export async function listAdminMembershipRequests(req: Request, res: Response, next: NextFunction) {
  try {
    if (!isAdmin(req)) return fail(res, 403, "Admin access required.");
    const status = String(req.query.status || "PENDING").toUpperCase();
    const rows = await requestQuery().where({ status }).sort({ createdAt: 1 }).lean();
    return res.json({ success: true, data: rows, meta: { total: rows.length } });
  } catch (error) { next(error); }
}

async function decide(req: Request, res: Response, next: NextFunction, admin: boolean) {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 400, "Invalid membership request id.");
    let reviewerRole: "SUPERVISOR" | "MANAGER" | "ADMIN";
    let companyId: any = null;
    if (admin) {
      if (!isAdmin(req)) return fail(res, 403, "Admin access required.");
      reviewerRole = "ADMIN";
    } else {
      const actor = await requireCompanyPermission(String(req.user?.id || ""), "company:members");
      reviewerRole = actor.role as "SUPERVISOR" | "MANAGER";
      companyId = actor.company._id;
    }
    const action = String(req.body?.action || "").toUpperCase();
    if (!['APPROVE', 'REJECT'].includes(action)) return fail(res, 400, "Action must be APPROVE or REJECT.");
    const filter: any = { _id: req.params.id, status: "PENDING" };
    if (companyId) filter.companyId = companyId;
    const row: any = await CompanyMembershipRequestModel.findOneAndUpdate(filter, { $set: {
      status: action === "APPROVE" ? "APPROVED" : "REJECTED",
      reviewedById: req.user?.id, reviewedByRole: reviewerRole,
      reviewNotes: String(req.body?.notes || "").trim(), reviewedAt: new Date(),
    } }, { new: true }).populate("requesterId", "name email registrationStatus isActive associateCompany").populate("companyId", "name");
    if (!row) return fail(res, 409, "This request is no longer pending. Refresh and try again.");
    if (action === "APPROVE") await finalizeApprovedCompanyMembership(String(row._id));
    await CompanyGovernanceAuditModel.create({ companyId: row.companyId?._id || row.companyId, actorId: req.user?.id, targetId: row._id, action: action === "APPROVE" ? "MEMBERSHIP_REQUEST_APPROVED" : "MEMBERSHIP_REQUEST_REJECTED", details: { reviewerRole, notes: row.reviewNotes } });
    const requester: any = row.requesterId;
    if (requester?.email) sendOperationalNotificationEmail({
      toEmail: requester.email, title: `Company request ${action === "APPROVE" ? "approved" : "rejected"}`,
      moduleLabel: "Company membership", summary: `${row.companyId?.name || "The company"} membership request was ${action.toLowerCase()}d.`,
      route: "/dashboard/company", reference: row.reviewNotes || undefined,
    }).catch(() => undefined);
    return res.json({ success: true, data: row });
  } catch (error) { next(error); }
}

export const reviewCompanyMembershipRequest = (req: Request, res: Response, next: NextFunction) => decide(req, res, next, false);
export const reviewAdminMembershipRequest = (req: Request, res: Response, next: NextFunction) => decide(req, res, next, true);
