import { VariantRateModel } from "../../database/models/variantRate";
import { ExecutionMode, HookFunction } from "../types";
import { evaluateVariantRateListingPolicy } from "../policies/variantRateListingPolicy";

export const variantRateLifecyclePreWriteHook: HookFunction = async (payload, mode, id) => {
  if (
    (mode !== ExecutionMode.CREATE && mode !== ExecutionMode.UPDATE) ||
    !Object.prototype.hasOwnProperty.call(payload || {}, "isLive")
  ) {
    return payload;
  }

  const now = new Date();
  const nextIsLive = payload.isLive === true || String(payload.isLive).toLowerCase() === "true";
  if (!nextIsLive) return { ...payload, isLive: false, unpublishedAt: now };

  if (mode === ExecutionMode.CREATE) {
    return {
      ...payload,
      isLive: true,
      firstLiveAt: now,
      listingCycleStartedAt: now,
      lastLiveAt: now,
      lastLiveDate: now,
      unpublishedAt: null,
    };
  }

  const listing: any = id
    ? await VariantRateModel.findById(id)
      .select("isLive createdAt firstLiveAt lastLiveAt lastLiveDate listingCycleStartedAt")
      .lean()
    : null;
  if (!listing || listing.isLive) return { ...payload, isLive: true };

  const policy = evaluateVariantRateListingPolicy(listing, now.getTime());
  return {
    ...payload,
    isLive: true,
    firstLiveAt: listing.firstLiveAt || policy.firstLiveAt || now,
    listingCycleStartedAt: policy.canStartCycle ? now : policy.cycleStartedAt,
    lastLiveAt: now,
    lastLiveDate: now,
    unpublishedAt: null,
  };
};
