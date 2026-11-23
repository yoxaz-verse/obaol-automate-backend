import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("operator capability summary contract", () => {
  it("is authenticated, hierarchy scoped, and aggregates both perspectives", () => {
    const controller = readFileSync(resolve(__dirname, "operatorHierarchyController.ts"), "utf8");
    const routes = readFileSync(resolve(__dirname, "../routes/v1/operatorHierarchyRoutes.ts"), "utf8");
    expect(routes).toContain('router.get("/:operatorId/capabilities", authenticateToken');
    expect(controller).toContain("getOperatorCompanyScope(operatorId)");
    expect(controller).toContain('registrationStatus: "APPROVED"');
    expect(controller).toContain("normalizeCompanyFunctionSlugs(company.providedCapabilities)");
    expect(controller).toContain('normalizeCompanyFunctionSlugs(company.soughtCapabilities, "sought")');
  });
});
