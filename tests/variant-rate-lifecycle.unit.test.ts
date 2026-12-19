import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/database/models/variantRate", () => ({ VariantRateModel: { findById: vi.fn() } }));

import { VariantRateModel } from "../src/database/models/variantRate";
import { ExecutionMode } from "../src/core/types";
import { variantRateLifecyclePreWriteHook } from "../src/core/hooks/variantRateLifecycleHook";
import { VARIANT_RATE_LISTING_CYCLE_MS } from "../src/core/policies/variantRateListingPolicy";

const mockedFindById = vi.mocked(VariantRateModel.findById);
const query = (listing: any) => ({ select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue(listing) }) });

describe("variant-rate listing lifecycle", () => {
  beforeEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

  it("starts timestamps when a listing is first published", async () => {
    const result: any = await variantRateLifecyclePreWriteHook({ isLive: true }, ExecutionMode.CREATE);
    expect(result.isLive).toBe(true);
    expect(result.firstLiveAt).toBeInstanceOf(Date);
    expect(result.listingCycleStartedAt).toEqual(result.firstLiveAt);
  });

  it("does not reset an active cycle after a live toggle", async () => {
    const cycleStart = new Date(Date.now() - 2 * 60 * 60 * 1000);
    mockedFindById.mockReturnValue(query({ isLive: false, firstLiveAt: cycleStart, listingCycleStartedAt: cycleStart }) as any);
    const result: any = await variantRateLifecyclePreWriteHook({ isLive: true }, ExecutionMode.UPDATE, "rate-1");
    expect(result.listingCycleStartedAt).toEqual(cycleStart);
  });

  it("starts a new cycle on a live transition after 24 hours", async () => {
    const cycleStart = new Date(Date.now() - VARIANT_RATE_LISTING_CYCLE_MS);
    mockedFindById.mockReturnValue(query({ isLive: false, firstLiveAt: cycleStart, listingCycleStartedAt: cycleStart }) as any);
    const result: any = await variantRateLifecyclePreWriteHook({ isLive: true }, ExecutionMode.UPDATE, "rate-1");
    expect(+result.listingCycleStartedAt).toBeGreaterThan(+cycleStart);
    expect(result.firstLiveAt).toEqual(cycleStart);
  });
});
