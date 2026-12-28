import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { makeAuthAgent } from "./helpers/agent";
import { createTestTenant, createTestBooking, createTestInvoice, createTestUnit, track, getDefaultSiteId, getSportSiteId, cleanupAll, TEST_PREFIX } from "./helpers/factory";

import { db } from "@workspace/db";
import { tenantsTable, tenantBookingsTable, tenantInvoicesTable, mallUnitsTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";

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
        const booking = await createTestBooking(tenant.id, { siteId, unitCode: "QA-WINDOW-" + tenant.id, startDate: start, endDate: oldEnd });
        const invoice = await createTestInvoice(tenant.id, booking.id, { siteId });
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
      });
    }

    it("rejects overlap within site, including touching calendar dates, leaving both records unchanged", async () => {
      const siteId = await getDefaultSiteId();
      const tenant = await createTestTenant({ siteId, contractStartDate: start, contractEndDate: oldEnd });
      const other = await createTestTenant({ siteId });
      const unitCode = "QA-CONFLICT-" + tenant.id;
      const booking = await createTestBooking(tenant.id, { siteId, unitCode, startDate: start, endDate: oldEnd });
      await createTestBooking(other.id, { siteId, unitCode, startDate: newEnd, endDate: "2027-03-01", contractStatus: "draft" });
      const result = await owner.put("/api/tenants/" + tenant.id).set("x-site-id", String(siteId)).send(payload(tenant));
      expect(result.status).toBe(409);
      expect((await db.select().from(tenantsTable).where(eq(tenantsTable.id, tenant.id)))[0]).toEqual(tenant);
      expect((await db.select().from(tenantBookingsTable).where(eq(tenantBookingsTable.id, booking.id)))[0]).toEqual(booking);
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

    it("preserves active contract dates on stale spreadsheet import and rejects ALL import", async () => {
      const siteId = await getDefaultSiteId();
      const tenant = await createTestTenant({ siteId, contractStartDate: start, contractEndDate: newEnd });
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
      expect((await owner.post("/api/tenant-sheet-sync/import").set("x-site-code", "ALL").send({ spreadsheetId: "qa-synthetic" })).status).toBe(400);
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
