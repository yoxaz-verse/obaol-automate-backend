import { Types } from "mongoose";
import { CatalogItemModel } from "../database/models/catalogItem";
import { DisplayedRateModel } from "../database/models/displayedRate";
import { VariantRateModel } from "../database/models/variantRate";
export const DEFAULT_LIVE_LISTING_DAYS = 1;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const PAST_LISTING_RETENTION_DAYS = 20;
export const PAST_LISTING_RETENTION_MS = PAST_LISTING_RETENTION_DAYS * DAY_MS;

export const pastListingRetentionCutoff = (now = new Date()) =>
  new Date(now.getTime() - PAST_LISTING_RETENTION_MS);

export const recentPastCondition = (now = new Date()) => ({
  unpublishedAt: { $gt: pastListingRetentionCutoff(now) },
});

export const syncVariantRateAvailability = async (
  ids: Array<string | Types.ObjectId>,
  isLive: boolean
) => {
  if (!ids.length) return;
  await Promise.all([
    CatalogItemModel.updateMany({ baseRateId: { $in: ids } }, { $set: { isLive } }),
    DisplayedRateModel.updateMany({ variantRate: { $in: ids } }, { $set: { isLive } }),
  ]);
};

const liveDurationMs = (duration: unknown) => {
  const days = Number(duration);
  return (Number.isFinite(days) && days > 0 ? days : DEFAULT_LIVE_LISTING_DAYS) * DAY_MS;
};

/** Turns off listings once their live duration has elapsed. */
export const expireStaleVariantRates = async (now = new Date()) => {
  const candidates: any[] = await VariantRateModel.find({
    isLive: true,
    isDeleted: { $ne: true },
  }).select("_id duration lastLiveAt lastLiveDate updatedAt createdAt").lean();

  const expiredIds = candidates
    .filter((row) => {
      // Legacy rows may predate the live timestamp fields; use their latest
      // persisted timestamp so they cannot remain live indefinitely.
      const liveSince = row.lastLiveAt || row.lastLiveDate || row.updatedAt || row.createdAt;
      return liveSince && now.getTime() >= new Date(liveSince).getTime() + liveDurationMs(row.duration);
    })
    .map((row) => row._id);

  if (!expiredIds.length) return 0;

  const result = await VariantRateModel.updateMany(
    { _id: { $in: expiredIds }, isLive: true },
    { $set: { isLive: false, unpublishedAt: now } }
  );
  await syncVariantRateAvailability(expiredIds, false);
  return result.modifiedCount;
};
