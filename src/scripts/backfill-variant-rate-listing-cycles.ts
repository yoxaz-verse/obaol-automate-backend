import mongoose from "mongoose";
import "dotenv/config";
import { VariantRateModel } from "../database/models/variantRate";

const run = async () => {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) throw new Error("MONGODB_URI or MONGO_URI is required.");
  await mongoose.connect(uri);

  const cursor = VariantRateModel.find({
    $or: [
      { firstLiveAt: null },
      { firstLiveAt: { $exists: false } },
      { listingCycleStartedAt: null },
      { listingCycleStartedAt: { $exists: false } },
    ],
  }).cursor();
  const counts = { liveTimestamp: 0, createdAtFallback: 0, drafts: 0, unchanged: 0 };

  for await (const listing of cursor) {
    const knownLiveAt = listing.lastLiveAt || listing.lastLiveDate || null;
    if (!knownLiveAt && !listing.isLive) {
      counts.drafts += 1;
      continue;
    }
    const fallback = knownLiveAt || listing.createdAt || null;
    if (!fallback) {
      counts.unchanged += 1;
      continue;
    }
    listing.firstLiveAt = listing.firstLiveAt || fallback;
    listing.listingCycleStartedAt = listing.listingCycleStartedAt || fallback;
    await listing.save();
    if (knownLiveAt) counts.liveTimestamp += 1;
    else counts.createdAtFallback += 1;
  }

  console.log(JSON.stringify(counts, null, 2));
  await mongoose.disconnect();
};

run().catch(async (error) => {
  console.error(error);
  await mongoose.disconnect();
  process.exitCode = 1;
});
