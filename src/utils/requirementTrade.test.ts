import { describe, expect, it } from "vitest";
import { normalizeBuyTradeInput } from "./requirementTrade";

describe("normalizeBuyTradeInput", () => {
  it("accepts a domestic requirement without a destination", () => {
    expect(normalizeBuyTradeInput({ orderType: "domestic" }, { from: "ignored" })).toEqual({
      error: "", trade: { orderType: "DOMESTIC", buyerMarket: "" }, route: { to: "", notes: "" },
    });
  });

  it("requires a destination for import and export", () => {
    expect(normalizeBuyTradeInput({ orderType: "IMPORT" }, {}).error).toMatch(/destination/i);
    expect(normalizeBuyTradeInput({ orderType: "EXPORT", buyerMarket: "INTERNATIONAL_BUYER" }, {}).error).toMatch(/destination/i);
  });

  it("requires and normalizes the export buyer market", () => {
    expect(normalizeBuyTradeInput({ orderType: "EXPORT" }, { to: "Dubai" }).error).toMatch(/buyer/i);
    expect(normalizeBuyTradeInput({ orderType: "export", buyerMarket: "international_buyer" }, { from: "Kochi", to: " Dubai ", notes: " Cold chain " })).toEqual({
      error: "", trade: { orderType: "EXPORT", buyerMarket: "INTERNATIONAL_BUYER" }, route: { to: "Dubai", notes: "Cold chain" },
    });
  });

  it("rejects a buyer market outside export", () => {
    expect(normalizeBuyTradeInput({ orderType: "DOMESTIC", buyerMarket: "DOMESTIC_BUYER" }, {}).error).toMatch(/only applies to Export/i);
  });
});
