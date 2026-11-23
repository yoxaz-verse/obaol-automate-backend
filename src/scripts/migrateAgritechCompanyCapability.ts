import dotenv from "dotenv";
import mongoose from "mongoose";
import { AssociateCompanyModel } from "../database/models/associateCompany";
import { CompanyCapabilityChangeRequestModel } from "../database/models/companyCapabilityChangeRequest";
import { CompanyFunctionModel } from "../database/models/companyFunction";
import { CompanyFunctionMappingModel } from "../database/models/companyFunctionMapping";
import { seedCompanyFunctions } from "../seeds/companyFunctions.seed";

dotenv.config();

const apply = process.argv.includes("--apply");

async function run() {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI || process.env.DB_URI || "";
  if (!uri) throw new Error("Missing Mongo connection string.");
  await mongoose.connect(uri);

  try {
    const sourcing = await CompanyFunctionModel.findOne({ slug: "sourcing" }).select("_id isActive").lean();
    const sourcingId = sourcing?._id;
    const companyFilter = {
      $or: [
        { providedCapabilities: "sourcing" },
        { soughtCapabilities: "sourcing" },
        ...(sourcingId ? [
          { providedCapabilityPriorities: sourcingId },
          { soughtCapabilityPriorities: sourcingId },
        ] : []),
      ],
    };
    const requestFilter = sourcingId ? {
      $or: [
        { requestedProvidedFunctionIds: sourcingId },
        { requestedSoughtFunctionIds: sourcingId },
        { requestedProvidedFunctionPriorities: sourcingId },
        { requestedSoughtFunctionPriorities: sourcingId },
      ],
    } : { _id: null };

    const [companies, mappings, requests] = await Promise.all([
      AssociateCompanyModel.countDocuments(companyFilter),
      sourcingId ? CompanyFunctionMappingModel.countDocuments({ functionId: sourcingId }) : 0,
      CompanyCapabilityChangeRequestModel.countDocuments(requestFilter),
    ]);

    if (!apply) {
      console.log(JSON.stringify({ mode: "dry-run", sourcingFunctionFound: Boolean(sourcingId), companies, mappings, requests }, null, 2));
      return;
    }

    await seedCompanyFunctions();
    if (sourcingId) {
      await CompanyCapabilityChangeRequestModel.updateMany(
        { ...requestFilter, status: "PENDING_REVIEW" },
        { $set: { status: "REJECTED", reviewNotes: "Sourcing was retired from the company capability taxonomy.", reviewedAt: new Date() } }
      );
      await Promise.all([
        CompanyFunctionModel.updateOne({ _id: sourcingId }, { $set: { isActive: false } }),
        CompanyFunctionMappingModel.deleteMany({ functionId: sourcingId }),
        AssociateCompanyModel.updateMany(companyFilter, {
          $pull: {
            providedCapabilities: "sourcing",
            soughtCapabilities: "sourcing",
            providedCapabilityPriorities: sourcingId,
            soughtCapabilityPriorities: sourcingId,
          },
        }),
        CompanyCapabilityChangeRequestModel.updateMany(requestFilter, {
          $pull: {
            requestedProvidedFunctionIds: sourcingId,
            requestedSoughtFunctionIds: sourcingId,
            requestedProvidedFunctionPriorities: sourcingId,
            requestedSoughtFunctionPriorities: sourcingId,
          },
        }),
      ]);
    }

    console.log(JSON.stringify({ mode: "apply", companiesUpdated: companies, mappingsRemoved: mappings, requestsUpdated: requests }, null, 2));
  } finally {
    await mongoose.disconnect();
  }
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
