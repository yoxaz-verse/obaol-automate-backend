import { describe, expect, it } from "vitest";
import { Types } from "mongoose";
import { RequirementModel } from "./requirement";

const valid = () => ({
  reference: "REQ-20261116-ABC123",
  mode: "SERVICE_ONLY",
  title: "Move and test a commodity load",
  createdBy: new Types.ObjectId(),
  items: [{
    type: "QUALITY_TESTING",
    title: "Quality / lab testing",
    fulfilmentMethod: "MATCHED_BIDDING",
    specifications: { notes: "Test moisture and residues" },
  }],
});

describe("RequirementModel", () => {
  it("accepts a service-only requirement with selected work", async () => {
    const row = new RequirementModel(valid());
    await expect(row.validate()).resolves.toBeUndefined();
    expect(row.status).toBe("DRAFT");
    expect(row.items[0].status).toBe("DRAFT");
  });

  it("stores a preferred transport provider and truck without awarding them", () => {
    const provider = new Types.ObjectId(); const vehicle = new Types.ObjectId();
    const row = new RequirementModel({ ...valid(), items: [{ type: "TRANSPORTATION", title: "Road movement", fulfilmentMethod: "INVITE_ONLY", invitedCompanyIds: [provider], preferredProviderCompanyId: provider, preferredVehicleId: vehicle }] });
    expect(row.validateSync()).toBeUndefined();
    expect(String(row.items[0].preferredProviderCompanyId)).toBe(String(provider));
    expect(String(row.items[0].preferredVehicleId)).toBe(String(vehicle));
    expect(row.items[0].awardedCompanyId).toBeNull();
  });

  it("stores an agreed trade as a requirement with seller approval and responsibilities", async () => {
    const productId = new Types.ObjectId(); const variantId = new Types.ObjectId();
    const row = new RequirementModel({
      ...valid(), mode: "TRADE", journeyType: "TRACK_EXISTING",
      fulfilmentStrategy: "TRACK_ONLY", identityVisibility: "PRIVATE", parties: { requesterName: "Buyer Ltd", sellerName: "Seller LLC", sellerEmail: "seller@example.com" },
      product: { productId, variantId, name: "Turmeric", variant: "Finger", quantity: 50, unit: "MT" }, route: { from: "Kochi", to: "Dubai" },
      trade: { tradeType: "INTERNATIONAL", creatorRole: "BUYER", incoterm: "CIF", responsibilities: { transportation: "SELLER", qualityTesting: "THIRD_PARTY" } },
      partyApproval: { status: "PENDING", sellerKind: "EXTERNAL", invitedAt: new Date() },
      stages: [{ key: "SELLER_CONFIRMED", label: "Seller confirmed", sortOrder: 1, ownerRole: "SELLER" }, { key: "COMPLETED", label: "Completed", sortOrder: 2, ownerRole: "REQUESTER" }],
      items: [{ type: "TRANSPORTATION", title: "Inland transportation", fulfilmentMethod: "DIRECT_ASSIGN", specifications: { responsibilityOwner: "SELLER" } }],
    });
    await expect(row.validate()).resolves.toBeUndefined();
    expect(row.stages).toHaveLength(2);
    expect(row.partyApproval?.status).toBe("PENDING");
    expect(row.trade?.responsibilities).toMatchObject({ transportation: "SELLER" });
    expect(String(row.product?.productId)).toBe(String(productId));
    expect(String(row.product?.variantId)).toBe(String(variantId));
    expect(row.items[0].type).toBe("TRANSPORTATION");
  });

  it("requires at least one supported requirement item", async () => {
    const row = new RequirementModel({ ...valid(), items: [] });
    await expect(row.validate()).rejects.toThrow("At least one requirement item is required");
  });

  it("rejects a non-positive product quantity", async () => {
    const row = new RequirementModel({ ...valid(), mode: "TRADE", journeyType: "BUY_PRODUCT", product: { name: "Turmeric", quantity: 0, unit: "MT" } });
    await expect(row.validate()).rejects.toThrow("Product quantity must be greater than zero");
  });

  it("rejects unsupported service types", async () => {
    const row = new RequirementModel({ ...valid(), items: [{ type: "UNKNOWN", title: "Unknown" }] });
    await expect(row.validate()).rejects.toThrow();
  });
});
