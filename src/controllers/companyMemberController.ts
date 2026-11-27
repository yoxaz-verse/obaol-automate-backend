import crypto from "crypto";
import { Request, Response, NextFunction } from "express";
import { AssociateModel } from "../database/models/associate";
import { AssociateCompanyModel } from "../database/models/associateCompany";
import { CompanyMemberInvitationModel } from "../database/models/companyMemberInvitation";
import FileModel from "../database/models/file";
import { requireCompanyPermission } from "../utils/companyRoles";
import { sendOperationalNotificationEmail } from "../utils/mailer";
import { CompanyGovernanceAuditModel } from "../database/models/companyGovernanceAudit";

const normalizeEmail = (value: unknown) => String(value || "").trim().toLowerCase();
const tokenHash = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
const fail = (res: Response, status: number, message: string) => res.status(status).json({ success: false, message });

export async function listCompanyMembers(req: Request, res: Response, next: NextFunction) {
  try {
    const actor = await requireCompanyPermission(String(req.user?.id || ""), "company:read");
    const [members, invitations] = await Promise.all([
      AssociateModel.find({ associateCompany: actor.company._id, isDeleted: { $ne: true } })
        .select("_id name email phone designation companyRole isActive createdAt")
        .populate("designation", "name").sort({ createdAt: 1 }).lean(),
      CompanyMemberInvitationModel.find({ companyId: actor.company._id, status: "PENDING" })
        .select("_id email intendedRole status expiresAt createdAt invitedBy").sort({ createdAt: -1 }).lean(),
    ]);
    const normalized = members.map((member: any) => ({
      ...member,
      companyRole: String(actor.company.supervisor) === String(member._id) ? "SUPERVISOR" : (member.companyRole || "STAFF"),
    }));
    return res.json({ success: true, data: { members: normalized, invitations } });
  } catch (error) { next(error); }
}

export async function inviteCompanyMember(req: Request, res: Response, next: NextFunction) {
  try {
    const actor = await requireCompanyPermission(String(req.user?.id || ""), "company:members");
    const email = normalizeEmail(req.body?.email);
    const intendedRole = String(req.body?.companyRole || "STAFF").toUpperCase();
    if (!/^\S+@\S+\.\S+$/.test(email)) return fail(res, 400, "Enter a valid email address.");
    if (!["MANAGER", "STAFF", "VIEWER"].includes(intendedRole)) return fail(res, 400, "Choose a valid company role.");
    if (intendedRole === "MANAGER" && actor.role !== "SUPERVISOR") return fail(res, 403, "Only the supervisor can invite a manager.");
    const existing: any = await AssociateModel.findOne({ email }).select("_id associateCompany").lean();
    if (existing?.associateCompany) return fail(res, 409, "This account already belongs to a company.");
    await CompanyMemberInvitationModel.updateMany({ companyId: actor.company._id, email, status: "PENDING" }, { $set: { status: "CANCELLED" } });
    const token = crypto.randomBytes(32).toString("hex");
    const invitation: any = await CompanyMemberInvitationModel.create({
      companyId: actor.company._id, email, intendedRole, invitedBy: actor.associate._id,
      tokenHash: tokenHash(token), expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    await CompanyGovernanceAuditModel.create({ companyId: actor.company._id, actorId: actor.associate._id, targetId: invitation._id, action: "MEMBER_INVITED", details: { email, intendedRole } });
    sendOperationalNotificationEmail({
      toEmail: email,
      title: "Company invitation",
      moduleLabel: "Company members",
      summary: "You have been invited to join a company workspace on OBAOL Supreme.",
      route: `/company-invitations/${token}`,
      reference: `Role: ${intendedRole}`,
    }).catch((error) => console.error("Company invitation email failed:", error?.message || error));
    return res.status(201).json({ success: true, data: { _id: invitation._id, email, intendedRole, status: invitation.status, expiresAt: invitation.expiresAt } });
  } catch (error) { next(error); }
}

export async function cancelCompanyInvitation(req: Request, res: Response, next: NextFunction) {
  try {
    const actor = await requireCompanyPermission(String(req.user?.id || ""), "company:members");
    const invitation: any = await CompanyMemberInvitationModel.findOne({ _id: req.params.id, companyId: actor.company._id, status: "PENDING" });
    if (!invitation) return fail(res, 404, "Pending invitation not found.");
    if (invitation.intendedRole === "MANAGER" && actor.role !== "SUPERVISOR") return fail(res, 403, "Only the supervisor can cancel a manager invitation.");
    invitation.status = "CANCELLED"; await invitation.save();
    await CompanyGovernanceAuditModel.create({ companyId: actor.company._id, actorId: actor.associate._id, targetId: invitation._id, action: "INVITATION_CANCELLED", details: { email: invitation.email } });
    return res.json({ success: true, data: invitation });
  } catch (error) { next(error); }
}

export async function updateCompanyMember(req: Request, res: Response, next: NextFunction) {
  try {
    const actor = await requireCompanyPermission(String(req.user?.id || ""), "company:members");
    const member: any = await AssociateModel.findOne({ _id: req.params.id, associateCompany: actor.company._id, isDeleted: { $ne: true } });
    if (!member) return fail(res, 404, "Company member not found.");
    if (String(member._id) === String(actor.company.supervisor)) return fail(res, 403, "The supervisor cannot be edited here.");
    const currentRole = String(member.companyRole || "STAFF");
    if (currentRole === "MANAGER" && actor.role !== "SUPERVISOR") return fail(res, 403, "Only the supervisor can manage managers.");
    if (req.body?.companyRole !== undefined) {
      const nextRole = String(req.body.companyRole).toUpperCase();
      if (!["MANAGER", "STAFF", "VIEWER"].includes(nextRole)) return fail(res, 400, "Choose a valid company role.");
      if (nextRole === "MANAGER" && actor.role !== "SUPERVISOR") return fail(res, 403, "Only the supervisor can appoint managers.");
      member.companyRole = nextRole;
    }
    if (req.body?.isActive !== undefined) member.isActive = Boolean(req.body.isActive);
    if (req.body?.name !== undefined) member.name = String(req.body.name || "").trim() || member.name;
    await member.save();
    await CompanyGovernanceAuditModel.create({ companyId: actor.company._id, actorId: actor.associate._id, targetId: member._id, action: "MEMBER_UPDATED", details: { companyRole: member.companyRole, isActive: member.isActive } });
    return res.json({ success: true, data: { _id: member._id, name: member.name, email: member.email, companyRole: member.companyRole, isActive: member.isActive } });
  } catch (error) { next(error); }
}

export async function transferCompanySupervision(req: Request, res: Response, next: NextFunction) {
  try {
    const actor = await requireCompanyPermission(String(req.user?.id || ""), "company:transfer");
    const target: any = await AssociateModel.findOne({ _id: req.body?.memberId, associateCompany: actor.company._id, companyRole: "MANAGER", isActive: true, isDeleted: { $ne: true } });
    if (!target) return fail(res, 400, "Choose an active company manager.");
    const session = await AssociateModel.startSession();
    try {
      await session.withTransaction(async () => {
        await AssociateCompanyModel.updateOne({ _id: actor.company._id, supervisor: actor.associate._id }, { $set: { supervisor: target._id } }, { session });
        await AssociateModel.updateOne({ _id: actor.associate._id }, { $set: { companyRole: "MANAGER" } }, { session });
        await AssociateModel.updateOne({ _id: target._id }, { $set: { companyRole: "SUPERVISOR" } }, { session });
      });
    } finally { await session.endSession(); }
    await CompanyGovernanceAuditModel.create({ companyId: actor.company._id, actorId: actor.associate._id, targetId: target._id, action: "SUPERVISOR_TRANSFERRED", details: { previousSupervisorId: actor.associate._id } });
    return res.json({ success: true, data: { supervisorId: target._id } });
  } catch (error) { next(error); }
}

export async function updateCompanyBranding(req: Request, res: Response, next: NextFunction) {
  try {
    const actor = await requireCompanyPermission(String(req.user?.id || ""), "company:branding");
    const field = String(req.body?.field || "");
    if (!["logo", "banner"].includes(field)) return fail(res, 400, "Branding field must be logo or banner.");
    let url = "";
    if (req.body?.fileId) {
      const file: any = await FileModel.findOne({ _id: req.body.fileId, uploadedBy: actor.associate._id }).lean();
      if (!file || !String(file.mimeType || "").startsWith("image/")) return fail(res, 400, "Choose an uploaded image owned by your account.");
      const maxBytes = field === "logo" ? 5 * 1024 * 1024 : 8 * 1024 * 1024;
      if (Number(file.size || 0) > maxBytes) return fail(res, 400, `${field === "logo" ? "Logo" : "Banner"} image is too large.`);
      url = String(file.url || "");
    }
    const company: any = await AssociateCompanyModel.findByIdAndUpdate(actor.company._id, { $set: { [field]: url } }, { new: true }).select("_id logo banner").lean();
    await CompanyGovernanceAuditModel.create({ companyId: actor.company._id, actorId: actor.associate._id, action: "BRANDING_UPDATED", details: { field, removed: !url } });
    return res.json({ success: true, data: company });
  } catch (error) { next(error); }
}

export async function inspectCompanyInvitation(req: Request, res: Response, next: NextFunction) {
  try {
    const invitation: any = await CompanyMemberInvitationModel.findOne({ tokenHash: tokenHash(req.params.token), status: "PENDING" }).populate("companyId", "name logo").lean();
    if (!invitation || new Date(invitation.expiresAt).getTime() <= Date.now()) return fail(res, 404, "This invitation is invalid or expired.");
    return res.json({ success: true, data: { email: invitation.email, intendedRole: invitation.intendedRole, expiresAt: invitation.expiresAt, company: invitation.companyId } });
  } catch (error) { next(error); }
}

export async function acceptCompanyInvitation(req: Request, res: Response, next: NextFunction) {
  try {
    const invitation: any = await CompanyMemberInvitationModel.findOne({ tokenHash: tokenHash(req.params.token), status: "PENDING" });
    if (!invitation || new Date(invitation.expiresAt).getTime() <= Date.now()) return fail(res, 404, "This invitation is invalid or expired.");
    let associate: any = await AssociateModel.findOne({ email: invitation.email });
    if (associate?.associateCompany) return fail(res, 409, "This account already belongs to a company.");
    if (!associate) {
      const name = String(req.body?.name || "").trim();
      const phone = String(req.body?.phone || "").trim();
      const password = String(req.body?.password || "");
      if (!name || !phone || password.length < 8) return fail(res, 400, "Name, phone, and a password of at least 8 characters are required.");
      associate = new AssociateModel({ name, email: invitation.email, phone, password, associateCompany: invitation.companyId, companyRole: invitation.intendedRole, hasCompany: true, companyMode: "existing", isEmailVerified: true, onboardingComplete: true, registrationStatus: "APPROVED" });
    } else {
      associate.associateCompany = invitation.companyId; associate.companyRole = invitation.intendedRole; associate.hasCompany = true; associate.companyMode = "existing";
    }
    await associate.save(); invitation.status = "ACCEPTED"; invitation.acceptedAt = new Date(); await invitation.save();
    await CompanyGovernanceAuditModel.create({ companyId: invitation.companyId, actorId: associate._id, targetId: associate._id, action: "INVITATION_ACCEPTED", details: { companyRole: invitation.intendedRole } });
    return res.json({ success: true, data: { companyId: invitation.companyId, email: invitation.email } });
  } catch (error) { next(error); }
}
