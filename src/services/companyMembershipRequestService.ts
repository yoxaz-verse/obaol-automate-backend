import mongoose from "mongoose";
import { AssociateModel } from "../database/models/associate";
import { CompanyMembershipRequestModel } from "../database/models/companyMembershipRequest";

export async function finalizeApprovedCompanyMembership(requestId: string) {
  const session = await mongoose.startSession();
  try {
    let allocated = false;
    await session.withTransaction(async () => {
      const request: any = await CompanyMembershipRequestModel.findOne({ _id: requestId, status: "APPROVED" }).session(session);
      if (!request) return;
      const associate: any = await AssociateModel.findById(request.requesterId).session(session);
      if (!associate || associate.isDeleted || associate.registrationStatus !== "APPROVED" || !associate.isActive) return;
      if (associate.associateCompany && String(associate.associateCompany) !== String(request.companyId)) {
        request.status = "REJECTED";
        request.reviewNotes = request.reviewNotes || "Requester already belongs to another company.";
        request.reviewedAt = request.reviewedAt || new Date();
        await request.save({ session });
        return;
      }
      const assignment = await AssociateModel.updateOne(
        { _id: associate._id, $or: [{ associateCompany: null }, { associateCompany: { $exists: false } }] },
        { $set: { associateCompany: request.companyId, companyRole: "STAFF", hasCompany: true, companyMode: "existing", isCompanyVerified: true } },
        { session },
      );
      if (!assignment.modifiedCount) return;
      request.status = "ALLOCATED";
      request.allocatedAt = new Date();
      await request.save({ session });
      allocated = true;
    });
    return allocated;
  } finally {
    await session.endSession();
  }
}

export async function finalizeApprovedMembershipsForAssociate(associateId: string) {
  const request: any = await CompanyMembershipRequestModel.findOne({ requesterId: associateId, status: "APPROVED" }).select("_id").lean();
  return request ? finalizeApprovedCompanyMembership(String(request._id)) : false;
}
