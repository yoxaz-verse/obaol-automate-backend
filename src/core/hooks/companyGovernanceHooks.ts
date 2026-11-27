import { ExecutionMode } from "../types";
import { requireCompanyPermission } from "../../utils/companyRoles";

const forbidden = () => { const error: any = new Error("Use the company governance controls for this change."); error.statusCode = 403; throw error; };

export async function associateGovernanceWriteHook(payload: any, mode: ExecutionMode, id: string | undefined, req: any) {
  if (String(req?.user?.role || "").toLowerCase() !== "associate") return payload;
  if (mode !== ExecutionMode.UPDATE || String(id || "") !== String(req.user.id || "")) return forbidden();
  if (["associateCompany", "companyRole", "isActive", "isDeleted", "registrationStatus"].some((field) => Object.prototype.hasOwnProperty.call(payload || {}, field))) return forbidden();
  return payload;
}

export async function companyGovernanceWriteHook(payload: any, mode: ExecutionMode, id: string | undefined, req: any) {
  if (String(req?.user?.role || "").toLowerCase() !== "associate") return payload;
  if (mode !== ExecutionMode.UPDATE) return forbidden();
  const actor = await requireCompanyPermission(String(req.user.id || ""), "company:profile");
  if (String(actor.company._id) !== String(id || "")) return forbidden();
  if (["supervisor", "logo", "banner", "isApproved", "registrationStatus", "approvedBy"].some((field) => Object.prototype.hasOwnProperty.call(payload || {}, field))) return forbidden();
  return payload;
}
