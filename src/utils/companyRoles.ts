import { AssociateModel } from "../database/models/associate";
import { AssociateCompanyModel } from "../database/models/associateCompany";

export type CompanyRole = "SUPERVISOR" | "MANAGER" | "STAFF" | "VIEWER";
export type CompanyPermission =
  | "company:read"
  | "company:operations"
  | "company:profile"
  | "company:branding"
  | "company:members"
  | "company:managers"
  | "company:transfer";

const ROLE_PERMISSIONS: Record<CompanyRole, CompanyPermission[]> = {
  SUPERVISOR: ["company:read", "company:operations", "company:profile", "company:branding", "company:members", "company:managers", "company:transfer"],
  MANAGER: ["company:read", "company:operations", "company:profile", "company:branding", "company:members"],
  STAFF: ["company:read", "company:operations"],
  VIEWER: ["company:read"],
};

export const permissionsForCompanyRole = (role: CompanyRole) => [...(ROLE_PERMISSIONS[role] || ROLE_PERMISSIONS.VIEWER)];

export async function resolveCompanyActor(userId: string) {
  const associate: any = await AssociateModel.findById(userId)
    .select("_id associateCompany companyRole isActive isDeleted")
    .lean();
  if (!associate || associate.isDeleted || !associate.isActive || !associate.associateCompany) return null;
  const company: any = await AssociateCompanyModel.findById(associate.associateCompany).select("_id supervisor").lean();
  if (!company) return null;
  const role: CompanyRole = String(company.supervisor) === String(associate._id)
    ? "SUPERVISOR"
    : (["MANAGER", "STAFF", "VIEWER"].includes(String(associate.companyRole)) ? associate.companyRole : "STAFF");
  return { associate, company, role, permissions: permissionsForCompanyRole(role) };
}

export async function requireCompanyPermission(userId: string, permission: CompanyPermission) {
  const actor = await resolveCompanyActor(userId);
  if (!actor || !actor.permissions.includes(permission)) {
    const error: any = new Error("You do not have permission to perform this company action.");
    error.statusCode = 403;
    throw error;
  }
  return actor;
}
