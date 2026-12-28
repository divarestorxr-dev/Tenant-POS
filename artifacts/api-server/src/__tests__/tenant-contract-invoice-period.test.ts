import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@workspace/db";
import { tenantBookingsTable, tenantInvoicesTable, tenantsTable } from "@workspace/db/schema";
import { asc, eq } from "drizzle-orm";
import { cleanupAll, createTestBooking, createTestInvoice, createTestTenant, getDefaultSiteId, getSportSiteId } from "./helpers/factory";
import { makeAuthAgent } from "./helpers/agent";
import { countContractBillingPeriods, createAllInvoicesForBooking, findUncoveredInvoicePeriods } from "../lib/auto-invoice";

let owner: Awaited<ReturnType<typeof makeAuthAgent>>;
beforeAll(async () => { owner = await makeAuthAgent("owner"); });
afterAll(cleanupAll);

async function fixture(siteId: number, endDate = "2027-03-31") {
  const tenant = await createTestTenant({ siteId, contractStartDate: "2027-01-01", contractEndDate: endDate });
  const booking = await createTestBooking(tenant.id, { siteId, unitCode: "QA104-" + tenant.id, startDate: "2027-01-01", endDate, durationMonths: countContractBillingPeriods("2027-01-01", endDate) });
  return { tenant, booking, siteId };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function change(f: Fixture, startDate?: string, endDate?: string) {
  const response = await owner.put("/api/tenants/" + f.tenant.id).set("x-site-id", String(f.siteId)).send({
    ...(startDate !== undefined ? { contractStartDate: startDate } : {}),
    ...(endDate !== undefined ? { contractEndDate: endDate } : {}),
    expectedContractWindow: { startDate: f.booking.startDate, endDate: f.booking.endDate, bookingId: f.booking.id },
  });
  expect(response.status).toBe(200);
}
async function invoices(f: Fixture) {
  return db.select().from(tenantInvoicesTable).where(eq(tenantInvoicesTable.bookingId, f.booking.id)).orderBy(asc(tenantInvoicesTable.periodStart));
}
async function existingInvoice(f: Fixture) {
  return createTestInvoice(f.tenant.id, f.booking.id, { siteId: f.siteId, periodStart: "2027-01-01", periodEnd: "2027-01-31", dueDate: "2027-01-06" });
}
async function generate(f: Fixture) {
  const [booking] = await db.select().from(tenantBookingsTable).where(eq(tenantBookingsTable.id, f.booking.id));
  const startDate = booking.startDate!, endDate = booking.endDate!;
  return createAllInvoicesForBooking({
    bookingId: booking.id, siteId: f.siteId, tenantId: f.tenant.id, unitCode: booking.unitCode,
    rentAmount: Number(booking.rentAmount), startDate, endDate,
    durationMonths: Math.min(booking.durationMonths!, countContractBillingPeriods(startDate, endDate)),
  });
}

describe("contract edit and automatic invoice periods", () => {
  for (const getSite of [getDefaultSiteId, getSportSiteId]) {
    it("mirrors a start-only edit in master and booking and preserves the previous invoice", async () => {
      const f = await fixture(await getSite());
      const old = await existingInvoice(f);
      await change(f, "2027-01-15");
      const [t] = await db.select().from(tenantsTable).where(eq(tenantsTable.id, f.tenant.id));
      const [b] = await db.select().from(tenantBookingsTable).where(eq(tenantBookingsTable.id, f.booking.id));
      expect(t).toMatchObject({ contractStartDate: "2027-01-15", contractEndDate: "2027-03-31" });
      expect(b).toMatchObject({ startDate: "2027-01-15", endDate: "2027-03-31" });
      const list = await owner.get("/api/tenants").set("x-site-id", String(f.siteId));
      expect(list.status).toBe(200);
      expect(list.body.find((r: { id: number }) => r.id === f.tenant.id)).toMatchObject({ contractStartDate: "2027-01-15", contractEndDate: "2027-03-31" });
      const detail = await owner.get("/api/tenants/" + f.tenant.id).set("x-site-id", String(f.siteId));
      expect(detail.status).toBe(200);
      expect(detail.body).toMatchObject({ contractStartDate: "2027-01-15", contractEndDate: "2027-03-31" });
      expect(await invoices(f)).toEqual([old]);
    });
  }

  it("generates only adjacent original-anchor months after an extension and reruns idempotently", async () => {
    const f = await fixture(await getDefaultSiteId(), "2027-01-31");
    const old = await existingInvoice(f);
    await change(f, undefined, "2027-03-31");
    const [updated] = await db.select().from(tenantBookingsTable).where(eq(tenantBookingsTable.id, f.booking.id));
    expect(updated.durationMonths).toBe(3);
    expect(await invoices(f)).toEqual([old]);
    expect(await generate(f)).toHaveLength(2);
    expect(await generate(f)).toHaveLength(0);
    const rows = await invoices(f);
    expect(rows[0]).toEqual(old);
    expect(rows.map(r => [r.periodStart, r.periodEnd])).toEqual([
      ["2027-01-01", "2027-01-31"], ["2027-02-01", "2027-02-28"], ["2027-03-01", "2027-03-31"],
    ]);
  });

  it("preserves an existing invoice and skips new overlapping windows when the start shifts", async () => {
    const f = await fixture(await getDefaultSiteId());
    const old = await existingInvoice(f);
    await change(f, "2027-01-15");
    expect(await invoices(f)).toEqual([old]);
    expect(await generate(f)).toHaveLength(2);
    const rows = await invoices(f);
    expect(rows[0]).toEqual(old);
    expect(rows.map(r => [r.periodStart, r.periodEnd])).toEqual([
      ["2027-01-01", "2027-01-31"], ["2027-02-15", "2027-03-14"], ["2027-03-15", "2027-03-31"],
    ]);
    expect(await generate(f)).toHaveLength(0);
    expect(await findUncoveredInvoicePeriods(f.booking.id, "2027-01-15", "2027-03-31")).toEqual([{ startDate: "2027-02-01", endDate: "2027-02-14" }]);
  });

  it("clamps newly generated periods to the shortened contract end", async () => {
    const f = await fixture(await getDefaultSiteId());
    await change(f, undefined, "2027-02-10");
    const [updated] = await db.select().from(tenantBookingsTable).where(eq(tenantBookingsTable.id, f.booking.id));
    expect(updated.durationMonths).toBe(2);
    expect(await generate(f)).toHaveLength(2);
    expect((await invoices(f)).map(r => [r.periodStart, r.periodEnd])).toEqual([
      ["2027-01-01", "2027-01-31"], ["2027-02-01", "2027-02-10"],
    ]);
    expect(await findUncoveredInvoicePeriods(f.booking.id, "2027-01-01", "2027-02-10")).toEqual([]);
  });
});
