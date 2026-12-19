import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/database/models/variantRate", () => ({
  VariantRateModel: { findById: vi.fn() },
}));

import { VariantRateModel } from "../src/database/models/variantRate";
import { ExecutionMode } from "../src/core/types";
import { variantRateListingLockPreWriteHook } from "../src/core/hooks/variantRateListingLockHook";
import {
  VARIANT_RATE_LISTING_CYCLE_MS,
  VARIANT_RATE_PRICE_EDIT_WINDOW_MS,
  evaluateVariantRateListingPolicy,
} from "../src/core/policies/variantRateListingPolicy";

const mockedFindById = vi.mocked(VariantRateModel.findById);
const actor = (role: string) => ({ user: { id: "actor-1", role } });
const query = (listing: any) => ({ select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue(listing) }) });

describe("variant-rate listing policy", () => {
  beforeEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

  it("uses exact one-hour and 24-hour boundaries", () => {
    const start = new Date("2026-01-01T00:00:00.000Z");
    const listing = { firstLiveAt: start, listingCycleStartedAt: start };
    expect(evaluateVariantRateListingPolicy(listing, +start + VARIANT_RATE_PRICE_EDIT_WINDOW_MS - 1).state).toBe("PRICE_EDITABLE");
    expect(evaluateVariantRateListingPolicy(listing, +start + VARIANT_RATE_PRICE_EDIT_WINDOW_MS).state).toBe("CYCLE_LOCKED");
    expect(evaluateVariantRateListingPolicy(listing, +start + VARIANT_RATE_LISTING_CYCLE_MS).state).toBe("CYCLE_EXPIRED");
  });

  it("allows full draft editing and draft deletion", async () => {
    mockedFindById.mockReturnValue(query({ _id: "rate-1", isLive: false }) as any);
    await expect(variantRateListingLockPreWriteHook(
      { rate: 125, unit: "KG" }, ExecutionMode.UPDATE, "rate-1", actor("Associate"),
    )).resolves.toEqual({ rate: 125, unit: "KG" });
    await expect(variantRateListingLockPreWriteHook(
      {}, ExecutionMode.DELETE, "rate-1", actor("Associate"),
    )).resolves.toEqual({});
  });

  it("protects server-owned lifecycle fields even on drafts", async () => {
    mockedFindById.mockReturnValue(query({ _id: "rate-1", isLive: false }) as any);
    await expect(variantRateListingLockPreWriteHook(
      { firstLiveAt: new Date(), listingCycleStartedAt: new Date() },
      ExecutionMode.UPDATE,
      "rate-1",
      actor("Associate"),
    )).rejects.toMatchObject({ status: 403 });
  });

  it("allows only rate and status during the first hour", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const listing = { _id: "rate-1", isLive: true, firstLiveAt: new Date(now - 1), listingCycleStartedAt: new Date(now - 1) };
    mockedFindById.mockReturnValue(query(listing) as any);
    await expect(variantRateListingLockPreWriteHook(
      { rate: 125 }, ExecutionMode.UPDATE, "rate-1", actor("Associate"),
    )).resolves.toEqual({ rate: 125 });
    await expect(variantRateListingLockPreWriteHook(
      { isLive: false }, ExecutionMode.UPDATE, "rate-1", actor("Associate"),
    )).resolves.toEqual({ isLive: false });
    await expect(variantRateListingLockPreWriteHook(
      { rate: 125, unit: "KG" }, ExecutionMode.UPDATE, "rate-1", actor("Associate"),
    )).rejects.toMatchObject({ status: 403 });
  });

  it("locks price and seller deletion after the first hour", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const listing = {
      _id: "rate-1", isLive: false,
      firstLiveAt: new Date(now - VARIANT_RATE_PRICE_EDIT_WINDOW_MS),
      listingCycleStartedAt: new Date(now - VARIANT_RATE_PRICE_EDIT_WINDOW_MS),
    };
    mockedFindById.mockReturnValue(query(listing) as any);
    await expect(variantRateListingLockPreWriteHook(
      { rate: 125 }, ExecutionMode.UPDATE, "rate-1", actor("Associate"),
    )).rejects.toMatchObject({ status: 403 });
    await expect(variantRateListingLockPreWriteHook(
      {}, ExecutionMode.DELETE, "rate-1", actor("Associate"),
    )).rejects.toMatchObject({ status: 403 });
  });

  it("keeps admin updates and deletion unrestricted", async () => {
    const req = actor("Admin");
    mockedFindById.mockReturnValue(query({ _id: "rate-1", firstLiveAt: new Date() }) as any);
    await expect(variantRateListingLockPreWriteHook(
      { rate: 200, unit: "KG" }, ExecutionMode.UPDATE, "rate-1", req,
    )).resolves.toEqual({ rate: 200, unit: "KG" });
    await expect(variantRateListingLockPreWriteHook(
      {}, ExecutionMode.DELETE, "rate-1", req,
    )).resolves.toEqual({});
  });
});
