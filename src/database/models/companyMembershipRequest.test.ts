import { describe, expect, it } from "vitest";
import { CompanyMembershipRequestModel } from "./companyMembershipRequest";

describe("CompanyMembershipRequest model", () => {
  const requesterId = "507f1f77bcf86cd799439011";
  const companyId = "507f191e810c19729de860ea";

  it("defaults self-registration requests to pending staff access", () => {
    const row: any = new CompanyMembershipRequestModel({ requesterId, companyId });
    expect(row.status).toBe("PENDING");
    expect(row.requestedRole).toBe("STAFF");
    expect(row.reviewedById).toBeNull();
    expect(row.allocatedAt).toBeNull();
  });

  it("rejects privilege escalation through the requested role", async () => {
    const row = new CompanyMembershipRequestModel({ requesterId, companyId, requestedRole: "MANAGER" });
    await expect(row.validate()).rejects.toMatchObject({ name: "ValidationError" });
  });

  it("supports terminal rejection and cancellation states", async () => {
    for (const status of ["REJECTED", "CANCELLED", "ALLOCATED"]) {
      const row = new CompanyMembershipRequestModel({ requesterId, companyId, status });
      await expect(row.validate()).resolves.toBeUndefined();
    }
  });
});
