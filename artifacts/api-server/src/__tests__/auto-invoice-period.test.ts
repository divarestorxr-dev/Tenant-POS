import { afterAll, describe, expect, it } from "vitest";
import { db } from "@workspace/db";
import { tenantInvoicesTable } from "@workspace/db/schema";
import { asc, eq } from "drizzle-orm";
import { cleanupAll, createTestTenant, createTestBooking, createTestInvoice } from "./helpers/factory";
import { addMonths, calcPeriodEnd, countContractBillingPeriods, createAllInvoicesForBooking } from "../lib/auto-invoice";

const iso = (d: Date) => d.toISOString().slice(0, 10);

describe("auto-invoice contract anniversary periods", () => {
  it("keeps a 24 September start anchored to the 24th", () => {
    const start = new Date("2026-09-24T00:00:00Z");
    expect(iso(addMonths(start, 0))).toBe("2026-09-24");
    expect(iso(calcPeriodEnd(start))).toBe("2026-10-23");
    const second = addMonths(start, 1);
    expect(iso(second)).toBe("2026-10-24");
    expect(iso(calcPeriodEnd(second))).toBe("2026-11-23");
  });

  it("clamps month-end anniversaries safely", () => {
    const start = new Date("2026-01-31T00:00:00Z");
    expect(iso(addMonths(start, 1))).toBe("2026-02-28");
  });

  it("does not count a billing period whose start is after contract end", () => {
    expect(countContractBillingPeriods("2026-09-24", "2027-12-21")).toBe(15);
    expect(countContractBillingPeriods("2026-08-24", "2027-12-21")).toBe(16);
  });

  it("handles same-day short contract as one period", () => {
    expect(countContractBillingPeriods("2026-09-24", "2026-09-24")).toBe(1);
  });
});

afterAll(cleanupAll);

async function bookingFixture() {
  const tenant = await createTestTenant();
  const booking = await createTestBooking(tenant.id, {
    startDate: "2027-01-31", endDate: "2027-04-10", rentAmount: "8000000",
    billingCycle: "monthly",
  });
  const opts = {
    bookingId: booking.id, siteId: booking.siteId!, tenantId: tenant.id,
    unitCode: booking.unitCode, rentAmount: 8000000,
    startDate: "2027-01-31", endDate: "2027-04-10", durationMonths: 4,
    serviceChargeAmount: 0, electricityChargeAmount: 0, waterChargeAmount: 0,
    otherChargeAmount: 0, trashChargeAmount: 0,
  };
  const periods = () => db.select({
    periodStart: tenantInvoicesTable.periodStart, periodEnd: tenantInvoicesTable.periodEnd,
  }).from(tenantInvoicesTable).where(eq(tenantInvoicesTable.bookingId, booking.id))
    .orderBy(asc(tenantInvoicesTable.periodStart));
  return { tenant, booking, opts, periods };
}

describe("automatic invoice generation in the isolated test database", () => {
  it("keeps month-end anniversaries contiguous, clamps end date, and is idempotent", async () => {
    const { opts, periods } = await bookingFixture();
    expect(await createAllInvoicesForBooking(opts)).toHaveLength(3);
    expect(await periods()).toEqual([
      { periodStart: "2027-01-31", periodEnd: "2027-02-27" },
      { periodStart: "2027-02-28", periodEnd: "2027-03-30" },
      { periodStart: "2027-03-31", periodEnd: "2027-04-10" },
    ]);
    expect(await createAllInvoicesForBooking(opts)).toHaveLength(0);
    expect(await periods()).toHaveLength(3);
  });

  it("serializes two automatic runs for the same booking without duplicate periods", async () => {
    const { opts, periods } = await bookingFixture();
    const [first, second] = await Promise.all([
      createAllInvoicesForBooking(opts), createAllInvoicesForBooking(opts),
    ]);
    expect(first.length + second.length).toBe(3);
    expect(await periods()).toHaveLength(3);
  });

  it("skips new periods overlapping an active historical invoice but allows adjacent periods", async () => {
    const { tenant, booking, opts, periods } = await bookingFixture();
    await createTestInvoice(tenant.id, booking.id, {
      periodStart: "2027-01-30", periodEnd: "2027-03-30", status: "unpaid",
    });
    expect(await createAllInvoicesForBooking(opts)).toHaveLength(1);
    expect(await periods()).toEqual([
      { periodStart: "2027-01-30", periodEnd: "2027-03-30" },
      { periodStart: "2027-03-31", periodEnd: "2027-04-10" },
    ]);
    expect(await createAllInvoicesForBooking(opts)).toHaveLength(0);
  });
});
