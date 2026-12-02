import dotenv from "dotenv";
import mongoose from "mongoose";
import { AssociateModel } from "../database/models/associate";
import { VariantRateModel } from "../database/models/variantRate";

dotenv.config();

export async function reconcileVariantRateCompanies(apply = false) {
  const listings: any[] = await VariantRateModel.find({
    $or: [{ associateCompany: null }, { associateCompany: { $exists: false } }],
    isDeleted: { $ne: true },
  }).select("_id associate").lean();
  const associateIds = [...new Set(listings.map((listing) => String(listing.associate || "")).filter(Boolean))];
  const associates: any[] = await AssociateModel.find({ _id: { $in: associateIds } }).select("_id associateCompany").lean();
  const companyByAssociate = new Map(associates.map((associate) => [String(associate._id), String(associate.associateCompany || "")]));
  const repairable = listings.filter((listing) => companyByAssociate.get(String(listing.associate || "")));
  const orphaned = listings.filter((listing) => !companyByAssociate.get(String(listing.associate || "")));

  let repaired = 0;
  if (apply && repairable.length) {
    const operations: any[] = repairable.map((listing) => ({
      updateOne: {
        filter: { _id: listing._id, $or: [{ associateCompany: null }, { associateCompany: { $exists: false } }] },
        update: { $set: { associateCompany: companyByAssociate.get(String(listing.associate)) } },
      },
    }));
    const result = await VariantRateModel.bulkWrite(operations);
    repaired = result.modifiedCount;
  }

  return {
    mode: apply ? "apply" : "audit",
    missingCompanyCount: listings.length,
    repairableCount: repairable.length,
    repairedCount: repaired,
    orphanedListingIds: orphaned.map((listing) => String(listing._id)),
  };
}

async function run() {
  const uri = String(process.env.MONGODB_URI || process.env.MONGO_URI || "");
  if (!uri) throw new Error("MONGODB_URI is missing.");
  await mongoose.connect(uri);
  try {
    console.log(JSON.stringify(await reconcileVariantRateCompanies(process.argv.includes("--apply")), null, 2));
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  run().catch((error) => {
    console.error("Variant-rate company reconciliation failed:", error?.message || error);
    process.exitCode = 1;
  });
}
