import { AssociateModel } from "../database/models/associate";
import { AssociateCompanyModel } from "../database/models/associateCompany";
import { NotificationEntityTypes, NotificationTypes } from "../constants/notificationTypes";
import { notificationService } from "./notificationService";
import { operationalNotificationService } from "./operationalNotificationService";

export async function notifyCompanyMembershipApprovers(params: {
  requestId: any;
  companyId: any;
  requesterId: any;
  requesterName: string;
}) {
  const company: any = await AssociateCompanyModel.findById(params.companyId).select("_id name supervisor").lean();
  if (!company) return { notificationCount: 0, emailCount: 0, warnings: ["Requested company was not found."] };
  const approvers: any[] = await AssociateModel.find({
    associateCompany: company._id,
    isActive: true,
    isDeleted: { $ne: true },
    $or: [{ _id: company.supervisor }, { companyRole: "MANAGER" }],
  }).select("_id").lean();
  const recipients = new Map<string, "Associate">();
  approvers.forEach((row) => notificationService.addRecipient(recipients, row._id, "Associate"));
  return operationalNotificationService.dispatch({
    recipientMap: recipients,
    actorId: String(params.requesterId || "") || null,
    type: NotificationTypes.COMPANY_MEMBERSHIP_REQUESTED,
    title: "New company membership request",
    message: `${params.requesterName || "An Associate"} requested allocation to ${company.name}.`,
    entityType: NotificationEntityTypes.APPROVAL,
    entityId: params.requestId,
    route: "/dashboard/company#membership-requests",
    payload: { requestId: String(params.requestId), companyId: String(company._id) },
    priority: "high",
    moduleLabel: "Company members",
    reference: "Requested role: STAFF",
  });
}
