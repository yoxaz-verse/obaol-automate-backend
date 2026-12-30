import { describe, expect, it } from "vitest";
import { ASSOCIATE_SIDEBAR_ROUTES, COMMON_ASSOCIATE_SIDEBAR_ROUTES, SIDEBAR_ROUTE_PATHS, canonicalizeGovernanceMappings, canonicalizeSidebarRoutePath, createBaselineSidebarMappings, deriveSidebarRouteAudience, deriveSidebarSectionOrder, resolvePublishedCapabilityMappings } from "./sidebarGovernanceRegistry";

describe("sidebar governance registry", () => {
  it("registers the complete inland transportation workspace as providing-only defaults", () => {
    const paths = ASSOCIATE_SIDEBAR_ROUTES.map(([, path]) => path).filter((path) => path.startsWith("/dashboard/inland-transportation"));
    expect(paths).toHaveLength(7);
    const mappings = createBaselineSidebarMappings(["inland-logistics", "buyer"]);
    for (const path of paths) {
      expect(mappings).toContainEqual(expect.objectContaining({ functionSlug: "inland-logistics", routePath: path, placement: "PROVIDING", status: "LIVE" }));
      expect(mappings).toContainEqual(expect.objectContaining({ functionSlug: "buyer", routePath: path, placement: "UNASSIGNED", status: "HIDDEN" }));
    }
  });
  it("describes seeker and provider audiences without exposing hidden assignments", () => {
    const audience = deriveSidebarRouteAudience([
      { functionSlug: "seller", routePath: "/dashboard/product", placement: "PROVIDING", status: "LIVE", order: 1 },
      { functionSlug: "buyer", routePath: "/dashboard/marketplace", placement: "BOTH", status: "LIVE", order: 2 },
      { functionSlug: "testing", routePath: "/dashboard/product", placement: "SEEKING", status: "HIDDEN", order: 3 },
      { functionSlug: "packaging", routePath: "/dashboard/product", placement: "OTHER_SERVICES", status: "LIVE", order: 4 },
    ]);
    expect(audience["/dashboard/product"]).toEqual([{ functionSlug: "seller", placement: "PROVIDING" }]);
    expect(audience["/dashboard/marketplace"]).toEqual([
      { functionSlug: "buyer", placement: "SEEKING" },
      { functionSlug: "buyer", placement: "PROVIDING" },
    ]);
  });

  it("creates a complete unique baseline for every function", () => {
    const mappings = createBaselineSidebarMappings(["buyer", "testing"]);
    expect(mappings).toHaveLength(ASSOCIATE_SIDEBAR_ROUTES.length * 2);
    expect(new Set(mappings.map((row) => `${row.functionSlug}:${row.routePath}`)).size).toBe(mappings.length);
    expect(mappings.every((row) => SIDEBAR_ROUTE_PATHS.has(row.routePath))).toBe(true);
  });

  it("merges legacy External Orders governance into canonical Requirements", () => {
    expect(canonicalizeSidebarRoutePath("/dashboard/external-orders")).toBe("/dashboard/requirements");
    expect(canonicalizeSidebarRoutePath("/dashboard/external-orders/new")).toBe("/dashboard/requirements");
    expect(canonicalizeGovernanceMappings([
      { functionSlug: "buyer", routePath: "/dashboard/external-orders", placement: "SEEKING", status: "COMING_SOON", order: 9 },
      { functionSlug: "buyer", routePath: "/dashboard/requirements", placement: "PROVIDING", status: "LIVE", order: 3 },
    ])).toEqual([
      { functionSlug: "buyer", routePath: "/dashboard/requirements", placement: "BOTH", status: "LIVE", order: 3 },
    ]);
  });

  it("keeps common routes outside function baselines and unknown future work hidden", () => {
    const buyer = createBaselineSidebarMappings(["buyer"]);
    const buyerPaths = new Set<string>(buyer.map((row) => row.routePath));
    expect(COMMON_ASSOCIATE_SIDEBAR_ROUTES.map(([, path]) => path)).toEqual(["/dashboard", "/dashboard/notifications", "/dashboard/guidance", "/dashboard/settings", "/dashboard/customer-support"]);
    expect(COMMON_ASSOCIATE_SIDEBAR_ROUTES.map(([, , , position]) => position)).toEqual(["TOP", "BOTTOM", "BOTTOM", "BOTTOM", "BOTTOM"]);
    expect(buyerPaths.has("/dashboard")).toBe(false);
    expect(buyerPaths.has("/dashboard/settings")).toBe(false);
    expect(buyer.find((row) => row.routePath === "/dashboard/quality-labs")?.status).toBe("HIDDEN");
  });

  it("removes common mappings and prefers work placement over other services", () => {
    const mappings = canonicalizeGovernanceMappings([
      { functionSlug: "buyer", routePath: "/dashboard", placement: "BOTH", status: "LIVE", order: 0 },
      { functionSlug: "buyer", routePath: "/dashboard/catalog", placement: "OTHER_SERVICES", status: "LIVE", order: 8 },
      { functionSlug: "buying", routePath: "/dashboard/catalog", placement: "SEEKING", status: "COMING_SOON", order: 2 },
    ]);
    expect(mappings).toEqual([{ functionSlug: "buyer", routePath: "/dashboard/catalog", placement: "SEEKING", status: "LIVE", order: 2 }]);
  });

  it("separates participant discovery from owned and operational workspaces", () => {
    const mappings = createBaselineSidebarMappings(["testing", "importing-to-india", "warehouse-storage"]);
    const find = (slug: string, routePath: string) => mappings.find((row) => row.functionSlug === slug && row.routePath === routePath);
    expect(find("testing", "/dashboard/quality-labs")?.placement).toBe("SEEKING");
    expect(find("testing", "/dashboard/quality-labs/my")?.placement).toBe("PROVIDING");
    expect(find("testing", "/dashboard/quality-labs/execution")?.status).toBe("LIVE");
    expect(find("importing-to-india", "/dashboard/imports/reservations")?.placement).toBe("SEEKING");
    expect(find("importing-to-india", "/dashboard/imports/my-listings")?.placement).toBe("PROVIDING");
    expect(find("warehouse-storage", "/dashboard/warehouse-rent")?.placement).toBe("SEEKING");
    expect(find("warehouse-storage", "/dashboard/warehouses/operations")?.placement).toBe("PROVIDING");
  });

  it("merges legacy buyer and seller mappings with the most available policy", () => {
    const mappings = canonicalizeGovernanceMappings([
      { functionSlug: "buyer", routePath: "/dashboard/marketplace", placement: "SEEKING", status: "COMING_SOON", order: 8 },
      { functionSlug: "buying", routePath: "/dashboard/marketplace", placement: "PROVIDING", status: "LIVE", order: 3 },
      { functionSlug: "selling", routePath: "/dashboard/product", placement: "PROVIDING", status: "HIDDEN", order: 4 },
    ]);
    expect(mappings).toEqual([
      { functionSlug: "buyer", routePath: "/dashboard/marketplace", placement: "BOTH", status: "LIVE", order: 3 },
      { functionSlug: "seller", routePath: "/dashboard/product", placement: "PROVIDING", status: "HIDDEN", order: 4 },
    ]);
  });

  it("canonicalizes and deduplicates legacy Document Studio mappings", () => {
    const mappings = canonicalizeGovernanceMappings([
      { functionSlug: "buyer", routePath: "/dashboard/commercial-documents", placement: "SEEKING", status: "COMING_SOON", order: 7 },
      { functionSlug: "buyer", routePath: "/dashboard/documentation", placement: "PROVIDING", status: "LIVE", order: 3 },
    ]);
    expect(canonicalizeSidebarRoutePath("/dashboard/commercial-documents")).toBe("/dashboard/documentation");
    expect(mappings).toEqual([
      { functionSlug: "buyer", routePath: "/dashboard/documentation", placement: "BOTH", status: "LIVE", order: 3 },
    ]);
    expect(canonicalizeGovernanceMappings(mappings)).toEqual(mappings);
  });

  it("derives an Important order for routes assigned to both work perspectives", () => {
    const order = deriveSidebarSectionOrder([
      { routePath: "/dashboard/orders", placement: "SEEKING", order: 8 },
      { routePath: "/dashboard/orders", placement: "PROVIDING", order: 3 },
      { routePath: "/dashboard/sample-requests", placement: "BOTH", order: 1 },
    ]);
    expect(order.IMPORTANT.slice(0, 2)).toEqual(["/dashboard/sample-requests", "/dashboard/orders"]);
  });
});

it("moves published export access to Buyer and filters paused capabilities and partner routes", () => {
  const mappings = resolvePublishedCapabilityMappings([
    { functionSlug: "exporting-from-india", routePath: "/dashboard/product", placement: "BOTH", status: "LIVE", order: 0 },
    { functionSlug: "buyer", routePath: "/dashboard/product", placement: "BOTH", status: "HIDDEN", order: 0 },
    { functionSlug: "buyer", routePath: "/dashboard/financial-partners", placement: "BOTH", status: "LIVE", order: 1 },
    { functionSlug: "finance-risk", routePath: "/dashboard/orders", placement: "BOTH", status: "LIVE", order: 2 },
    { functionSlug: "importing-to-india", routePath: "/dashboard/imports", placement: "BOTH", status: "LIVE", order: 3 },
  ]);
  expect(mappings.map(({ functionSlug, routePath, status }) => [functionSlug, routePath, status])).toEqual([
    ["buyer", "/dashboard/product", "LIVE"],
    ["importing-to-india", "/dashboard/imports", "LIVE"],
  ]);
});
