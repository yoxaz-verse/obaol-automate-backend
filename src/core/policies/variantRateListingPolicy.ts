export const VARIANT_RATE_PRICE_EDIT_WINDOW_MS = 60 * 60 * 1000;
export const VARIANT_RATE_LISTING_CYCLE_MS = 24 * 60 * 60 * 1000;

export type VariantRateListingState =
  | "DRAFT"
  | "PRICE_EDITABLE"
  | "CYCLE_LOCKED"
  | "CYCLE_EXPIRED";

const timestamp = (value: any): number | null => {
  if (!value) return null;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
};

export const variantRateFirstLiveAt = (listing: any): number | null =>
  timestamp(listing?.firstLiveAt) ??
  timestamp(listing?.lastLiveAt) ??
  timestamp(listing?.lastLiveDate);

export const variantRateCycleStartedAt = (listing: any): number | null =>
  timestamp(listing?.listingCycleStartedAt) ??
  timestamp(listing?.lastLiveAt) ??
  timestamp(listing?.lastLiveDate) ??
  (variantRateFirstLiveAt(listing) ? timestamp(listing?.createdAt) : null);

export const evaluateVariantRateListingPolicy = (listing: any, now = Date.now()) => {
  const firstLiveAt = variantRateFirstLiveAt(listing);
  const cycleStartedAt = variantRateCycleStartedAt(listing);
  const cycleAgeMs = cycleStartedAt === null ? null : Math.max(0, now - cycleStartedAt);

  let state: VariantRateListingState = "DRAFT";
  if (firstLiveAt !== null && cycleAgeMs !== null) {
    if (cycleAgeMs < VARIANT_RATE_PRICE_EDIT_WINDOW_MS) state = "PRICE_EDITABLE";
    else if (cycleAgeMs < VARIANT_RATE_LISTING_CYCLE_MS) state = "CYCLE_LOCKED";
    else state = "CYCLE_EXPIRED";
  }

  return {
    state,
    hasBeenLive: firstLiveAt !== null,
    canEditAll: state === "DRAFT",
    canEditRate: state === "DRAFT" || state === "PRICE_EDITABLE",
    canDelete: state === "DRAFT",
    canToggleLive: true,
    canStartCycle: state === "DRAFT" || state === "CYCLE_EXPIRED",
    firstLiveAt: firstLiveAt === null ? null : new Date(firstLiveAt),
    cycleStartedAt: cycleStartedAt === null ? null : new Date(cycleStartedAt),
    priceEditableUntil: cycleStartedAt === null
      ? null
      : new Date(cycleStartedAt + VARIANT_RATE_PRICE_EDIT_WINDOW_MS),
    cycleEndsAt: cycleStartedAt === null
      ? null
      : new Date(cycleStartedAt + VARIANT_RATE_LISTING_CYCLE_MS),
  };
};

export const variantRateListingPolicyView = (listing: any, now = Date.now()) => {
  const policy = evaluateVariantRateListingPolicy(listing, now);
  return {
    state: policy.state,
    canEditAll: policy.canEditAll,
    canEditRate: policy.canEditRate,
    canDelete: policy.canDelete,
    canToggleLive: policy.canToggleLive,
    canStartCycle: policy.canStartCycle,
    firstLiveAt: policy.firstLiveAt,
    cycleStartedAt: policy.cycleStartedAt,
    priceEditableUntil: policy.priceEditableUntil,
    cycleEndsAt: policy.cycleEndsAt,
  };
};
