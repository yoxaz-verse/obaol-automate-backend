import mongoose from "mongoose";
import { MONGODB_URI } from "../config";
import { AssociateModel } from "../database/models/associate";
import { AssociateCompanyModel } from "../database/models/associateCompany";

async function run() {
  await mongoose.connect(MONGODB_URI);
  await AssociateModel.updateMany({ associateCompany: { $ne: null }, companyRole: { $exists: false } }, { $set: { companyRole: "STAFF" } });
  const companies: any[] = await AssociateCompanyModel.find({ supervisor: { $ne: null } }).select("_id supervisor").lean();
  for (const company of companies) {
    await AssociateModel.updateOne({ _id: company.supervisor, associateCompany: company._id }, { $set: { companyRole: "SUPERVISOR" } });
  }
  console.log(`Backfilled company roles for ${companies.length} supervised companies.`);
  await mongoose.disconnect();
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
