import { getTenantIdsForUser } from "../middlewares/auth";

describe("tenant membership filtering", () => {
  it("excludes inactive memberships while retaining active and legacy null-status memberships", () => {
    const req = { user: { role: "tenant_user", tenantAccess: [
      { tenantId: 11, status: "active" },
      { tenantId: 22, status: "inactive" },
      { tenantId: 33, status: null },
    ] } } as any;
    expect(getTenantIdsForUser(req)).toEqual([11, 33]);
  });

  it("does not return tenant memberships for staff roles", () => {
    const req = { user: { role: "admin", tenantAccess: [{ tenantId: 11, status: "active" }] } } as any;
    expect(getTenantIdsForUser(req)).toEqual([]);
  });
});
