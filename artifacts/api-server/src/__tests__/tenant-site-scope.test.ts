import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { tenantsTable } from "@workspace/db/schema";
import { siteScope, newRecordSite, retainsRecordSite, matchingTenantSite, parseTenantIds } from "../lib/tenant-site-scope";
import { makeAuthAgent } from "./helpers/agent";
import { createTestTenant, cleanupAll, getDefaultSiteId, getSportSiteId, TEST_PREFIX, track } from "./helpers/factory";

describe("site-scoped record policy", () => {
  const dialect = new PgDialect();

  it("binds a concrete location in the SQL predicate", () => {
    const result = dialect.sqlToQuery(siteScope(tenantsTable.siteId, 7)!);
    expect(result.sql).toContain('"site_id"');
    expect(result.params).toEqual([7]);
  });

  it("fails closed for invalid scope and preserves explicitly resolved ALL scope", () => {
    for (const invalid of [-1, NaN, 1.5, 2147483648]) {
      expect(dialect.sqlToQuery(siteScope(tenantsTable.siteId, invalid)!).sql).toBe("false");
    }
    expect(siteScope(tenantsTable.siteId, 0)).toBeUndefined();
  });

  it("requires a concrete location for new records", () => {
    expect(newRecordSite(7, 8)).toBe(7);
    expect(newRecordSite(0, 8)).toBe(8);
    expect(newRecordSite(0, undefined)).toBeNull();
    expect(newRecordSite(0, null)).toBeNull();
    expect(newRecordSite(0, 0)).toBeNull();
    expect(newRecordSite(-1, 7)).toBeNull();
  });

  it("preserves existing location and validates tenant/booking consistency", () => {
    expect(retainsRecordSite(7, undefined)).toBe(true);
    expect(retainsRecordSite(7, 7)).toBe(true);
    expect(retainsRecordSite(7, 8)).toBe(false);
    expect(retainsRecordSite(7, null)).toBe(false);
    expect(matchingTenantSite(7, 7)).toBe(true);
    expect(matchingTenantSite(7, 8)).toBe(false);
    expect(matchingTenantSite(null, null)).toBe(false);
    expect(matchingTenantSite(0, 0)).toBe(false);
  });

  it("rejects invalid batch selections without partially accepting IDs", () => {
    expect(parseTenantIds(["1", 2, "2"])).toEqual([1, 2]);
    for (const invalid of [null, [], [1, ""], [1, false], [1, "1.5"], [1, -2], [1, "2e1"], [2147483648]]) {
      expect(parseTenantIds(invalid)).toBeNull();
    }
  });
});

describe("Tenant POS scoped CRUD regression on synthetic data", () => {
  let owner: Awaited<ReturnType<typeof makeAuthAgent>>;
  let siteA: number;
  let siteB: number;
  beforeAll(async () => {
    owner = await makeAuthAgent("owner");
    siteA = await getDefaultSiteId();
    siteB = await getSportSiteId();
  });
  afterAll(cleanupAll);

  it("keeps same-site tenant updates and profile reads working", async () => {
    const tenant = await createTestTenant({ siteId: siteA });
    const payload = { businessName: TEST_PREFIX + " Scoped edit", ownerName: "QA Owner", status: "active" };
    const edit = await owner.put("/api/tenants/" + tenant.id).set("x-site-id", String(siteA)).send(payload);
    expect(edit.status).toBe(200);
    expect(edit.body.siteId).toBe(siteA);
    const detail = await owner.get("/api/tenants/" + tenant.id + "/profile").set("x-site-id", String(siteA));
    expect(detail.status).toBe(200);
    expect(detail.body.tenant.businessName).toBe(payload.businessName);
  });

  it("keeps explicitly scoped and Owner ALL list reads consistent", async () => {
    const a = await createTestTenant({ siteId: siteA });
    const b = await createTestTenant({ siteId: siteB });
    const local = await owner.get("/api/tenants").set("x-site-id", String(siteA));
    expect(local.status).toBe(200);
    expect(local.body.some((t: { id: number }) => t.id === a.id)).toBe(true);
    expect(local.body.every((t: { siteId: number }) => t.siteId === siteA)).toBe(true);
    const all = await owner.get("/api/tenants").set("x-site-code", "ALL");
    expect(all.status).toBe(200);
    expect(all.body.some((t: { id: number }) => t.id === a.id)).toBe(true);
    expect(all.body.some((t: { id: number }) => t.id === b.id)).toBe(true);
  });

  it("creates a draft booking in the tenant's selected site", async () => {
    const tenant = await createTestTenant({ siteId: siteA });
    const payload = { tenantId: tenant.id, unitCode: "QA-SCOPE-" + tenant.id,
      startDate: "2027-01-01", endDate: "2027-02-01", contractStatus: "draft",
      rentAmount: "0", totalAmount: "0", paidAmount: "0", remainingAmount: "0" };
    const created = await owner.post("/api/bookings").set("x-site-id", String(siteA)).send(payload);
    expect(created.status).toBe(201);
    track("bookings", created.body.id);
    expect(created.body.siteId).toBe(siteA);
    const detail = await owner.get("/api/bookings/" + created.body.id).set("x-site-id", String(siteA));
    expect(detail.status).toBe(200);
    expect(detail.body.tenantId).toBe(tenant.id);
  });

  it("keeps valid same-site bulk removal atomic for disposable synthetic tenants", async () => {
    const a = await createTestTenant({ siteId: siteA });
    const b = await createTestTenant({ siteId: siteA });
    const removed = await owner.delete("/api/tenants/bulk").query({ ids: a.id + "," + b.id }).set("x-site-id", String(siteA));
    expect(removed.status).toBe(200);
    expect(removed.body.deleted).toBe(2);
    expect((await owner.get("/api/tenants/" + a.id).set("x-site-id", String(siteA))).status).toBe(404);
    expect((await owner.get("/api/tenants/" + b.id).set("x-site-id", String(siteA))).status).toBe(404);
  });
});

