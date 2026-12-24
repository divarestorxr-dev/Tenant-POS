import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { db } from "@workspace/db";
import { mallSitesTable, tenantsTable, tenantBookingsTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { makeAuthAgent } from "./helpers/agent";
import { clearSitesCache } from "../middlewares/site-context";
import {
  createTestTenant, createTestBooking, cleanupAll, TEST_PREFIX, track,
  getDefaultSiteId, getSportSiteId, getSiteCompanyId,
} from "./helpers/factory";

let owner: Awaited<ReturnType<typeof makeAuthAgent>>;
let sites: Array<{ siteId: number; companyId: number }>;
const extraSites: number[] = [];

beforeAll(async () => {
  owner = await makeAuthAgent("owner");
  sites = await Promise.all([await getDefaultSiteId(), await getSportSiteId()].map(async siteId => {
    const companyId = await getSiteCompanyId(siteId);
    if (companyId == null) throw new Error("Synthetic site fixture lacks company");
    return { siteId, companyId };
  }));
  expect(sites[0].companyId).not.toBe(sites[1].companyId);
});

afterAll(async () => {
  await cleanupAll();
  for (const id of extraSites) await db.delete(mallSitesTable).where(eq(mallSitesTable.id, id));
  clearSitesCache();
});

function tenantPayload(overrides: Record<string, unknown> = {}) {
  return { businessName: TEST_PREFIX + " Company mapping", ownerName: "QA Owner", status: "active", ...overrides };
}

function bookingPayload(tenantId: number, overrides: Record<string, unknown> = {}) {
  return {
    tenantId, unitCode: "QA-COMPANY-" + tenantId,
    startDate: "2027-01-01", endDate: "2027-02-01",
    contractStatus: "draft", rentAmount: "0", totalAmount: "0",
    paidAmount: "0", remainingAmount: "0", ...overrides,
  };
}

async function persistedTenant(id: number) {
  const [row] = await db.select().from(tenantsTable).where(eq(tenantsTable.id, id));
  return row;
}
async function persistedBooking(id: number) {
  const [row] = await db.select().from(tenantBookingsTable).where(eq(tenantBookingsTable.id, id));
  return row;
}

describe("site-master company identity on synthetic records", () => {
  it("derives new tenant and draft booking company IDs for both locations", async () => {
    for (const site of sites) {
      const tenant = await owner.post("/api/tenants").set("x-site-id", String(site.siteId))
        .send(tenantPayload());
      expect(tenant.status).toBe(201);
      track("tenants", tenant.body.id);
      expect(tenant.body.companyId).toBe(site.companyId);
      expect((await persistedTenant(tenant.body.id)).companyId).toBe(site.companyId);
      const booking = await owner.post("/api/bookings").set("x-site-id", String(site.siteId))
        .send(bookingPayload(tenant.body.id));
      expect(booking.status).toBe(201);
      track("bookings", booking.body.id);
      expect(booking.body.companyId).toBe(site.companyId);
      expect((await persistedBooking(booking.body.id)).companyId).toBe(site.companyId);
    }
  });

  it("accepts a consistent explicit company and treats omitted/null input as derived", async () => {
    const site = sites[0];
    const tenant = await owner.post("/api/tenants").set("x-site-id", String(site.siteId))
      .send(tenantPayload({ companyId: site.companyId }));
    expect(tenant.status).toBe(201);
    track("tenants", tenant.body.id);
    const booking = await owner.post("/api/bookings").set("x-site-id", String(site.siteId))
      .send(bookingPayload(tenant.body.id, { companyId: null }));
    expect(booking.status).toBe(201);
    track("bookings", booking.body.id);
    expect((await persistedBooking(booking.body.id)).companyId).toBe(site.companyId);
  });

  it("rejects inconsistent requested company on create", async () => {
    const site = sites[0];
    const tenant = await createTestTenant({ siteId: site.siteId });
    const otherCompany = sites[1].companyId;
    const result = await owner.post("/api/tenants").set("x-site-id", String(site.siteId))
      .send(tenantPayload({ companyId: otherCompany }));
    expect(result.status).toBe(400);
    const booking = await owner.post("/api/bookings").set("x-site-id", String(site.siteId))
      .send(bookingPayload(tenant.id, { companyId: otherCompany }));
    expect(booking.status).toBe(400);
  });

  it("requires a mapped company for new data and leaves an unmapped site unchanged", async () => {
    const [site] = await db.insert(mallSitesTable).values({
      code: "QA-COMPANY-" + Date.now().toString(36), name: "QA site for unmapped master",
      companyId: null, type: "mall_tenant",
    }).returning();
    extraSites.push(site.id);
    clearSitesCache(); // normal site cache refresh after creating this disposable fixture
    const existingTenant = await createTestTenant({ siteId: site.id, companyId: null });
    const created = await owner.post("/api/tenants").set("x-site-id", String(site.id)).send(tenantPayload());
    expect(created.status).toBe(409);
    const booking = await owner.post("/api/bookings").set("x-site-id", String(site.id))
      .send(bookingPayload(existingTenant.id));
    expect(booking.status).toBe(409);
  });

  it("can create a new booking for a same-site legacy tenant without changing the tenant", async () => {
    const site = sites[0];
    const tenant = await createTestTenant({ siteId: site.siteId, companyId: null, boothNumber: null });
    const before = await persistedTenant(tenant.id);
    const booking = await owner.post("/api/bookings").set("x-site-id", String(site.siteId))
      .send(bookingPayload(tenant.id));
    expect(booking.status).toBe(201);
    track("bookings", booking.body.id);
    expect((await persistedBooking(booking.body.id)).companyId).toBe(site.companyId);
    const after = await persistedTenant(tenant.id);
    expect(after.companyId).toBe(before.companyId);
    expect(after.boothNumber).toBe(before.boothNumber);
  });

  it("preserves canonical identity on routine edits when company input is null or omitted", async () => {
    const site = sites[0];
    const tenant = await createTestTenant({ siteId: site.siteId, companyId: site.companyId });
    const booking = await createTestBooking(tenant.id, { siteId: site.siteId, companyId: site.companyId, contractStatus: "draft" });
    const update = await owner.put("/api/tenants/" + tenant.id).set("x-site-id", String(site.siteId))
      .send(tenantPayload({ companyId: null }));
    expect(update.status).toBe(200);
    const updatedBooking = await owner.put("/api/bookings/" + booking.id).set("x-site-id", String(site.siteId))
      .send(bookingPayload(tenant.id));
    expect(updatedBooking.status).toBe(200);
    expect((await persistedTenant(tenant.id)).companyId).toBe(site.companyId);
    expect((await persistedBooking(booking.id)).companyId).toBe(site.companyId);
  });

  it("keeps historical null identity untouched by ordinary edits", async () => {
    const site = sites[1];
    const tenant = await createTestTenant({ siteId: site.siteId, companyId: null });
    const booking = await createTestBooking(tenant.id, { siteId: site.siteId, companyId: null, contractStatus: "draft" });
    const changed = await owner.put("/api/tenants/" + tenant.id).set("x-site-id", String(site.siteId))
      .send(tenantPayload());
    expect(changed.status).toBe(200);
    const changedBooking = await owner.put("/api/bookings/" + booking.id).set("x-site-id", String(site.siteId))
      .send(bookingPayload(tenant.id, { companyId: null }));
    expect(changedBooking.status).toBe(200);
    expect((await persistedTenant(tenant.id)).companyId).toBeNull();
    expect((await persistedBooking(booking.id)).companyId).toBeNull();
  });

  it("keeps ordinary edits separate from an explicit company change", async () => {
    const site = sites[1];
    const tenant = await createTestTenant({ siteId: site.siteId, companyId: null });
    const booking = await createTestBooking(tenant.id, { siteId: site.siteId, companyId: null, contractStatus: "draft" });
    const changed = await owner.put("/api/tenants/" + tenant.id).set("x-site-id", String(site.siteId))
      .send(tenantPayload({ companyId: site.companyId }));
    expect(changed.status).toBe(400);
    const changedBooking = await owner.put("/api/bookings/" + booking.id).set("x-site-id", String(site.siteId))
      .send(bookingPayload(tenant.id, { companyId: site.companyId }));
    expect(changedBooking.status).toBe(400);
    expect((await persistedTenant(tenant.id)).companyId).toBeNull();
    expect((await persistedBooking(booking.id)).companyId).toBeNull();
  });
});
