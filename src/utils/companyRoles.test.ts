import { describe, expect, it } from "vitest";
import { permissionsForCompanyRole } from "./companyRoles";

describe("company role presets", () => {
  it("gives supervisors the protected transfer and manager permissions", () => {
    expect(permissionsForCompanyRole("SUPERVISOR")).toEqual(expect.arrayContaining(["company:members", "company:managers", "company:branding", "company:transfer"]));
  });

  it("allows managers to manage branding and ordinary members but not supervisors or managers", () => {
    const permissions = permissionsForCompanyRole("MANAGER");
    expect(permissions).toEqual(expect.arrayContaining(["company:members", "company:branding", "company:profile", "company:operations"]));
    expect(permissions).not.toContain("company:managers");
    expect(permissions).not.toContain("company:transfer");
  });

  it("keeps viewers read only", () => {
    expect(permissionsForCompanyRole("VIEWER")).toEqual(["company:read"]);
  });
});
