import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { makeAuthAgent } from "./helpers/agent";
import { createTestTenant, createTestBooking, createTestInvoice, createTestPayment, createTestUnit, track, getDefaultSiteId, getSportSiteId, cleanupAll, TEST_PREFIX } from "./helpers/factory";

import { db } from "@workspace/db";
import { tenantsTable, tenantBookingsTable, tenantInvoicesTable, tenantPaymentsTable, mallUnitsTable } from "@workspace/db/schema";
import { eq, sql } from "drizzle-orm";

import { readFromSheet } from "../services/google-sheets";
vi.mock("../services/google-sheets", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/google-sheets")>(),
  readFromSheet: vi.fn(),
}));

let owner: any;
let cashier: any;

beforeAll(async () => {
  owner = await makeAuthAgent("owner");
  cashier = await makeAuthAgent("cashier");
});

afterAll(cleanupAll);

describe("Fase 1+8 — Tenant CRUD & Validasi", () => {
  describe("GET /api/tenants", () => {
    it("mengembalikan array tenant", async () => {
      const res = await owner.get("/api/tenants");
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
    });

    it("cashier tidak bisa akses (403)", async () => {
      const res = await cashier.get("/api/tenants");
      expect(res.status).toBe(403);
    });
  });

  describe("POST /api/tenants", () => {
    it("membuat tenant baru dengan data valid", async () => {
      const res = await owner.post("/api/tenants").send({
        businessName: `${TEST_PREFIX} Toko Baru`,
        ownerName: "Budi Santoso",
        phone: "08123456789",
        email: "budi@test.com",
        status: "active",
        areaName: "",
      });
      expect(res.status).toBe(201);
      expect(res.body.businessName).toContain("Toko Baru");
      expect(res.body.id).toBeTypeOf("number");
    });

    it("gagal jika businessName kosong (400)", async () => {
      const res = await owner.post("/api/tenants").send({
        ownerName: "Tidak ada nama toko",
        status: "active",
        areaName: "",
      });
      expect(res.status).toBe(400);
    });

    it("gagal jika ownerName kosong (400)", async () => {
      const res = await owner.post("/api/tenants").send({
        businessName: `${TEST_PREFIX} Toko Tanpa Owner`,
        status: "active",
        areaName: "",
      });
      expect(res.status).toBe(400);
    });
  });

  describe("GET /api/tenants/:id", () => {
    it("mengembalikan detail tenant berdasarkan ID", async () => {
      const tenant = await createTestTenant();
      const res = await owner.get(`/api/tenants/${tenant.id}`);
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(tenant.id);
    });

    it("404 jika ID tidak ditemukan", async () => {
      const res = await owner.get("/api/tenants/99999999");
      expect(res.status).toBe(404);
    });

    it("400 jika ID bukan angka", async () => {
      const res = await owner.get("/api/tenants/bukan-angka");
      expect(res.status).toBe(400);
    });
  });

  describe("PUT /api/tenants/:id", () => {
    it("memperbarui data tenant dengan benar", async () => {
      const tenant = await createTestTenant();
      const res = await owner.put(`/api/tenants/${tenant.id}`).send({
        businessName: `${TEST_PREFIX} Toko Diperbarui`,
        ownerName: "Owner Baru",
        status: "active",
        areaName: "",
      });
      expect(res.status).toBe(200);
      expect(res.body.businessName).toContain("Diperbarui");
    });

    it("gagal update jika businessName kosong (400)", async () => {
      const tenant = await createTestTenant();
      const res = await owner.put(`/api/tenants/${tenant.id}`).send({
        ownerName: "Owner Ada",
        status: "active",
        areaName: "",
      });
      expect(res.status).toBe(400);
    });
  });

  describe("Atomic contract window regression (synthetic)", () => {
    const start = "2026-07-01";
    const oldEnd = "2026-12-31";
    const newEnd = "2027-01-31";
    const payload = (tenant: Awaited<ReturnType<typeof createTestTenant>>, end = newEnd) => ({
      businessName: tenant.businessName, ownerName: tenant.ownerName, siteId: tenant.siteId,
      contractStartDate: start, contractEndDate: end,
    });

    for (const getSite of [getDefaultSiteId, getSportSiteId]) {
      it("extends active booking and tenant atomically, list/detail agree, invoice unchanged", async () => {
        const siteId = await getSite();
        const tenant = await createTestTenant({ siteId, contractStartDate: start, contractEndDate: oldEnd, defaultRentAmount: "123456", defaultServiceChargeAmount: "1000", defaultElectricityChargeAmount: "2000", defaultWaterChargeAmount: "3000", defaultOtherChargeAmount: "4000", defaultTrashChargeAmount: "5000", areaName: "QA Area", status: "aktif" });
        const unit = await createTestUnit({ siteId, unitCode: "QA-WINDOW-" + tenant.id, defaultRentAmount: "123456" });
        const booking = await createTestBooking(tenant.id, { siteId, unitCode: "QA-WINDOW-" + tenant.id, startDate: start, endDate: oldEnd, durationMonths: 6 });
        const invoice = await createTestInvoice(tenant.id, booking.id, { siteId });
        const payment = await createTestPayment(tenant.id, booking.id, { siteId });
        const response = await owner.put("/api/tenants/" + tenant.id).set("x-site-id", String(siteId)).send(payload(tenant));
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        expect(response.body.contractEndDate).toBe(newEnd);
        const [actualTenant] = await db.select().from(tenantsTable).where(eq(tenantsTable.id, tenant.id));
        expect(actualTenant).toEqual({ ...tenant, contractEndDate: newEnd, updatedAt: actualTenant.updatedAt });
        const [actualUnit] = await db.select().from(mallUnitsTable).where(eq(mallUnitsTable.id, unit.id));
        expect(actualUnit).toEqual(unit);
        const list = await owner.get("/api/tenants").set("x-site-id", String(siteId));
        expect(list.body.find((r: { id: number }) => r.id === tenant.id)).toMatchObject({ contractStartDate: start, contractEndDate: newEnd });
        const detail = await owner.get("/api/tenants/" + tenant.id).set("x-site-id", String(siteId));
        expect(detail.body.contractEndDate).toBe(newEnd);
        const [actualBooking] = await db.select().from(tenantBookingsTable).where(eq(tenantBookingsTable.id, booking.id));
        expect(actualBooking).toEqual({ ...booking, endDate: newEnd, durationMonths: 7, updatedAt: actualBooking.updatedAt });
        const [actualInvoice] = await db.select().from(tenantInvoicesTable).where(eq(tenantInvoicesTable.id, invoice.id));
        expect(actualInvoice).toEqual(invoice);
        expect((await db.select().from(tenantPaymentsTable).where(eq(tenantPaymentsTable.id, payment.id)))[0]).toEqual(payment);
      });
    }

    it("rejects genuine overlap within site, leaving both records unchanged", async () => {
      const siteId = await getDefaultSiteId();
      const tenant = await createTestTenant({ siteId, contractStartDate: start, contractEndDate: oldEnd });
      const other = await createTestTenant({ siteId });
      const unitCode = "QA-CONFLICT-" + tenant.id;
      const booking = await createTestBooking(tenant.id, { siteId, unitCode, startDate: start, endDate: oldEnd });
      await createTestBooking(other.id, { siteId, unitCode, startDate: "2027-01-30", endDate: "2027-03-01", contractStatus: "draft" });
      const result = await owner.put("/api/tenants/" + tenant.id).set("x-site-id", String(siteId)).send(payload(tenant));
      expect(result.status).toBe(409);
      expect((await db.select().from(tenantsTable).where(eq(tenantsTable.id, tenant.id)))[0]).toEqual(tenant);
      expect((await db.select().from(tenantBookingsTable).where(eq(tenantBookingsTable.id, booking.id)))[0]).toEqual(booking);
    });

    it("preserves baseline touching-date booking create and edit behavior", async () => {
      const siteId = await getDefaultSiteId();
      const tenant = await createTestTenant({ siteId, phone: null });
      const other = await createTestTenant({ siteId, phone: null });
      const unitCode = "QA-BOUNDARY-" + tenant.id;
      await createTestBooking(other.id, { siteId, unitCode, startDate: newEnd, endDate: "2027-03-01", contractStatus: "draft" });
      await createTestBooking(other.id, { siteId, unitCode, startDate: null, endDate: "2027-03-01", contractStatus: "draft" });
      const body = { tenantId: tenant.id, siteId, unitCode, startDate: start, endDate: newEnd,
        contractStatus: "draft", rentAmount: "0", totalAmount: "0" };
      const create = await owner.post("/api/bookings").set("x-site-id", String(siteId)).send(body);
      expect(create.status, JSON.stringify(create.body)).toBe(201);
      expect(create.body.durationMonths).toBe(7);
      track("bookings", create.body.id);
      const update = await owner.put("/api/bookings/" + create.body.id).set("x-site-id", String(siteId)).send(body);
      expect(update.status, JSON.stringify(update.body)).toBe(200);
      expect(update.body.endDate).toBe(newEnd);
      expect(update.body.durationMonths).toBe(7);
      const conflict = await owner.put("/api/bookings/" + create.body.id).set("x-site-id", String(siteId)).send({ ...body, endDate: "2027-02-01" });
      expect(conflict.status).toBe(409);
    });

    it("isolates other sites and preserves unrelated booking, including Owner ALL list", async () => {
      const siteA = await getDefaultSiteId();
      const siteB = await getSportSiteId();
      const tenant = await createTestTenant({ siteId: siteA, contractStartDate: start, contractEndDate: oldEnd });
      const other = await createTestTenant({ siteId: siteB });
      const unitCode = "QA-SITES-" + tenant.id;
      const booking = await createTestBooking(tenant.id, { siteId: siteA, unitCode, startDate: start, endDate: oldEnd });
      const otherBooking = await createTestBooking(other.id, { siteId: siteB, unitCode, startDate: start, endDate: "2027-04-01" });
      expect((await owner.put("/api/tenants/" + tenant.id).set("x-site-id", String(siteB)).send(payload(tenant))).status).toBe(404);
      expect((await owner.put("/api/tenants/" + tenant.id).set("x-site-code", "ALL").send(payload(tenant))).status).toBe(200);
      expect((await db.select().from(tenantBookingsTable).where(eq(tenantBookingsTable.id, otherBooking.id)))[0]).toEqual(otherBooking);
      expect((await db.select().from(tenantBookingsTable).where(eq(tenantBookingsTable.id, booking.id)))[0].endDate).toBe(newEnd);
      const all = await owner.get("/api/tenants").set("x-site-code", "ALL");
      expect(all.body.find((r: { id: number }) => r.id === tenant.id).contractEndDate).toBe(newEnd);
    });

    it("rejects reversed/invalid/null active dates without writing", async () => {
      const tenant = await createTestTenant({ contractStartDate: start, contractEndDate: oldEnd });
      const booking = await createTestBooking(tenant.id, { startDate: start, endDate: oldEnd });
      for (const end of ["2026-06-30", "2027-02-30", null]) {
        const response = await owner.put("/api/tenants/" + tenant.id).send({ ...payload(tenant), contractEndDate: end });
        expect(response.status).toBe(400);
      }
      expect((await db.select().from(tenantBookingsTable).where(eq(tenantBookingsTable.id, booking.id)))[0]).toEqual(booking);
      expect((await db.select().from(tenantsTable).where(eq(tenantsTable.id, tenant.id)))[0]).toEqual(tenant);
    });

    it("blocks ambiguity when multiple active bookings exist", async () => {
      const tenant = await createTestTenant({ contractStartDate: start, contractEndDate: oldEnd });
      const a = await createTestBooking(tenant.id, { unitCode: "QA-A-" + tenant.id, startDate: start, endDate: oldEnd });
      const b = await createTestBooking(tenant.id, { unitCode: "QA-B-" + tenant.id, startDate: start, endDate: oldEnd });
      expect((await owner.put("/api/tenants/" + tenant.id).send(payload(tenant))).status).toBe(409);
      for (const booking of [a, b]) {
        expect((await db.select().from(tenantBookingsTable).where(eq(tenantBookingsTable.id, booking.id)))[0]).toEqual(booking);
      }
    });

    it("rejects stale expected window but allows unrelated edits without reverting booking", async () => {
      const tenant = await createTestTenant({ contractStartDate: start, contractEndDate: oldEnd });
      const booking = await createTestBooking(tenant.id, { unitCode: "QA-STALE-" + tenant.id, startDate: start, endDate: oldEnd });
      const first = await owner.put("/api/tenants/" + tenant.id).send(payload(tenant));
      expect(first.status).toBe(200);
      const stale = await owner.put("/api/tenants/" + tenant.id).send({
        ...payload(tenant, "2027-02-28"), expectedContractWindow: { startDate: start, endDate: oldEnd, bookingId: booking.id },
      });
      expect(stale.status).toBe(409);
      const edit = await owner.put("/api/tenants/" + tenant.id).send({ businessName: tenant.businessName, ownerName: "New owner synthetic" });
      expect(edit.status).toBe(200);
      expect((await db.select().from(tenantBookingsTable).where(eq(tenantBookingsTable.id, booking.id)))[0].endDate).toBe(newEnd);
    });

    it("serializes overlapping booking create and tenant date extension for the same unit", async () => {
      const siteId = await getDefaultSiteId();
      const tenant = await createTestTenant({ siteId, contractStartDate: start, contractEndDate: oldEnd });
      const other = await createTestTenant({ siteId });
      const unitCode = "QA-RACE-" + tenant.id;
      await createTestBooking(tenant.id, { siteId, unitCode, startDate: start, endDate: oldEnd });
      const [extend, create] = await Promise.all([
        owner.put("/api/tenants/" + tenant.id).set("x-site-id", String(siteId)).send(payload(tenant)),
        owner.post("/api/bookings").set("x-site-id", String(siteId)).send({
          tenantId: other.id, siteId, unitCode, startDate: "2027-01-01", endDate: "2027-03-01",
          contractStatus: "draft", rentAmount: "0", totalAmount: "0",
        }),
      ]);
      if (create.status === 201) track("bookings", create.body.id);
      expect([[200, 409], [409, 201]]).toContainEqual([extend.status, create.status]);
      const list = await owner.get("/api/tenants").set("x-site-id", String(siteId));
      expect(list.body.find((r: { id: number }) => r.id === tenant.id).contractEndDate).toBe(extend.status === 200 ? newEnd : oldEnd);
    });

    it("preserves active contract dates on stale spreadsheet import at a site and in ALL", async () => {
      const siteId = await getDefaultSiteId();
      const tenant = await createTestTenant({ siteId, businessName: `${TEST_PREFIX} Sheet Unique ${Date.now()}`, contractStartDate: start, contractEndDate: newEnd });
      const booking = await createTestBooking(tenant.id, { siteId, startDate: start, endDate: newEnd });
      vi.mocked(readFromSheet).mockResolvedValue([
        ["nama usaha", "nama pemilik", "start_date", "end_date"],
        [tenant.businessName, tenant.ownerName, start, oldEnd],
      ]);
      const result = await owner.post("/api/tenant-sheet-sync/import").set("x-site-id", String(siteId)).send({ spreadsheetId: "qa-synthetic" });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(result.body.protectedContractDates).toBe(1);
      expect((await db.select().from(tenantsTable).where(eq(tenantsTable.id, tenant.id)))[0].contractEndDate).toBe(newEnd);
      expect((await db.select().from(tenantBookingsTable).where(eq(tenantBookingsTable.id, booking.id)))[0]).toEqual(booking);
      const preview = await owner.post("/api/tenant-sheet-sync/preview").set("x-site-code", "ALL").send({ spreadsheetId: "qa-synthetic" });
      expect(preview.status).toBe(200);
      expect(preview.body.tenants[0]).toMatchObject({ isNew: false, isAmbiguous: false });
      const all = await owner.post("/api/tenant-sheet-sync/import").set("x-site-code", "ALL").send({ spreadsheetId: "qa-synthetic" });
      expect(all.status, JSON.stringify(all.body)).toBe(200);
      expect(all.body).toMatchObject({ updated: 1, protectedContractDates: 1, ambiguousRows: 0 });
      expect((await db.select().from(tenantsTable).where(eq(tenantsTable.id, tenant.id)))[0].contractEndDate).toBe(newEnd);
      expect((await db.select().from(tenantBookingsTable).where(eq(tenantBookingsTable.id, booking.id)))[0]).toEqual(booking);
    });

    it("ALL import skips ambiguous identities and requires explicit site for new rows", async () => {
      const siteA = await getDefaultSiteId();
      const siteB = await getSportSiteId();
      const businessName = `${TEST_PREFIX} Duplicate Sheet ${Date.now()}`;
      const ownerName = "Sheet synthetic";
      const a = await createTestTenant({ siteId: siteA, businessName, ownerName, contractStartDate: start, contractEndDate: oldEnd });
      const b = await createTestTenant({ siteId: siteB, businessName, ownerName, contractStartDate: start, contractEndDate: oldEnd });
      const newName = businessName + " new";
      vi.mocked(readFromSheet).mockResolvedValue([
        ["nama usaha", "nama pemilik", "start_date", "end_date"],
        [businessName, ownerName, start, newEnd],
        [newName, ownerName, start, oldEnd],
      ]);
      const preview = await owner.post("/api/tenant-sheet-sync/preview").set("x-site-code", "ALL").send({ spreadsheetId: "qa-synthetic" });
      expect(preview.status).toBe(200);
      expect(preview.body.tenants).toMatchObject([{ isNew: false, isAmbiguous: true, needsSite: false }, { isNew: true, isAmbiguous: false, needsSite: true }]);
      const result = await owner.post("/api/tenant-sheet-sync/import").set("x-site-code", "ALL").send({ spreadsheetId: "qa-synthetic" });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(result.body).toMatchObject({ inserted: 0, updated: 0, skipped: 2, ambiguousRows: 1, needsSiteRows: 1 });
      expect((await db.select().from(tenantsTable).where(eq(tenantsTable.businessName, newName))).length).toBe(0);
      vi.mocked(readFromSheet).mockResolvedValue([
        ["nama usaha", "nama pemilik", "start_date", "end_date"],
        [newName, ownerName, start, oldEnd],
      ]);
      const scoped = await owner.post("/api/tenant-sheet-sync/import").set("x-site-id", String(siteA)).send({ spreadsheetId: "qa-synthetic" });
      expect(scoped.status, JSON.stringify(scoped.body)).toBe(200);
      const [created] = await db.select().from(tenantsTable).where(eq(tenantsTable.businessName, newName));
      if (created) track("tenants", created.id);
      expect(scoped.body).toMatchObject({ inserted: 1, updated: 0, skipped: 0, needsSiteRows: 0 });
      expect(created).toMatchObject({ siteId: siteA, contractEndDate: oldEnd });
      expect((await db.select().from(tenantsTable).where(eq(tenantsTable.id, a.id)))[0]).toEqual(a);
      expect((await db.select().from(tenantsTable).where(eq(tenantsTable.id, b.id)))[0]).toEqual(b);
    });

    it("keeps the migrated QA tenant site NOT NULL contract", async () => {
      const result = await db.execute(sql`select is_nullable from information_schema.columns
        where table_schema = 'public' and table_name = 'tenants' and column_name = 'site_id'`);
      expect(result.rows[0]).toMatchObject({ is_nullable: "NO" });
    });

    it("rejects date edit when a linked active booking belongs to a different site", async () => {
      const siteA = await getDefaultSiteId();
      const siteB = await getSportSiteId();
      const tenant = await createTestTenant({ siteId: siteA, contractStartDate: start, contractEndDate: oldEnd });
      const booking = await createTestBooking(tenant.id, { siteId: siteB, startDate: start, endDate: oldEnd });
      const result = await owner.put("/api/tenants/" + tenant.id).set("x-site-code", "ALL").send(payload(tenant));
      expect(result.status).toBe(409);
      expect((await db.select().from(tenantsTable).where(eq(tenantsTable.id, tenant.id)))[0]).toEqual(tenant);
      expect((await db.select().from(tenantBookingsTable).where(eq(tenantBookingsTable.id, booking.id)))[0]).toEqual(booking);
    });

    it("supports standalone tenant dates with no active booking", async () => {
      const tenant = await createTestTenant({ contractStartDate: start, contractEndDate: oldEnd });
      const result = await owner.put("/api/tenants/" + tenant.id).send(payload(tenant));
      expect(result.status).toBe(200);
      expect(result.body.contractEndDate).toBe(newEnd);
    });
  });

  describe("DELETE /api/tenants/:id", () => {
    it("menghapus tenant dan mengembalikan success", async () => {
      const tenant = await createTestTenant({ businessName: `${TEST_PREFIX} Tenant Hapus` });
      const res = await owner.delete(`/api/tenants/${tenant.id}`);
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });

    it("404 jika tenant tidak ditemukan", async () => {
      const res = await owner.delete("/api/tenants/99999999");
      expect(res.status).toBe(404);
    });
  });

  describe("Upload Logo — validasi tipe file", () => {
    it("menolak file SVG berbahaya (400 atau 415)", async () => {
      const res = await owner
        .post("/api/uploads/tenant-logo")
        .attach("logo", Buffer.from("<svg><script>alert(1)</script></svg>"), {
          filename: "malicious.svg",
          contentType: "image/svg+xml",
        });
      expect([400, 415, 422, 500]).toContain(res.status);
    });

    it("menolak file HTML (400 atau 415)", async () => {
      const res = await owner
        .post("/api/uploads/tenant-logo")
        .attach("logo", Buffer.from("<html><body>hack</body></html>"), {
          filename: "hack.html",
          contentType: "text/html",
        });
      expect([400, 415, 422, 500]).toContain(res.status);
    });
  });
});
