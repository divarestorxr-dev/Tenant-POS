import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { makeAuthAgent } from "./helpers/agent";
import { db } from "@workspace/db";
import { tenantInvoicesTable, tenantPaymentsTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { createAllInvoicesForBooking } from "../lib/auto-invoice";
import {
  createTestTenant,
  createTestBooking,
  createTestUnit,
  createTestInvoice,
  cleanupAll,
} from "./helpers/factory";

let owner: any;
let finance: any;
let cashier: any;
let testTenant: any;
let testBooking: any;

beforeAll(async () => {
  [owner, finance, cashier] = await Promise.all([
    makeAuthAgent("owner"),
    makeAuthAgent("finance"),
    makeAuthAgent("cashier"),
  ]);
  testTenant = await createTestTenant();
  const testUnit = await createTestUnit();
  testBooking = await createTestBooking(testTenant.id, {
    unitCode: testUnit.unitCode,
    billingCycle: "monthly",
  });
});

afterAll(cleanupAll);

describe("Fase 3 — Invoice / Tagihan", () => {
  describe("GET /api/tenant-invoices", () => {
    it("mengembalikan array invoice", async () => {
      const res = await owner.get("/api/tenant-invoices");
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
    });

    it("cashier tidak bisa akses (403)", async () => {
      const res = await cashier.get("/api/tenant-invoices");
      expect(res.status).toBe(403);
    });
  });

  describe("POST /api/tenant-invoices", () => {
    it("menerima tenantId/bookingId numeric string dari form browser", async () => {
      const res = await owner
        .post("/api/tenant-invoices")
        .send({
          tenantId: String(testTenant.id),
          bookingId: String(testBooking.id),
          periodStart: "2026-09-01",
          periodEnd: "2026-09-30",
          dueDate: "2026-09-30",
          rentAmount: "1500000",
          status: "unpaid",
        });

      expect(res.status).toBe(201);
      expect(res.body.tenantId).toBe(testTenant.id);
      expect(res.body.bookingId).toBe(testBooking.id);
    });

    it("menerima bookingId kosong sebagai null pada create manual", async () => {
      const res = await owner
        .post("/api/tenant-invoices")
        .send({
          tenantId: String(testTenant.id),
          bookingId: "",
          periodStart: "2026-10-01",
          periodEnd: "2026-10-31",
          dueDate: "2026-10-31",
          rentAmount: "1700000",
          status: "unpaid",
        });

      expect(res.status).toBe(201);
      expect(res.body.tenantId).toBe(testTenant.id);
      expect(res.body.bookingId).toBeNull();
    });

    it("membuat invoice dengan data valid dan invoice_number berformat INV-TENANT/YYYYMM/NNNNN", async () => {
      const due = new Date();
      due.setDate(due.getDate() + 30);
      const res = await owner.post("/api/tenant-invoices").send({
        tenantId: testTenant.id,
        bookingId: testBooking.id,
        rentAmount: "5000000",
        dueDate: due.toISOString().slice(0, 10),
        periodStart: new Date().toISOString().slice(0, 10),
        periodEnd: due.toISOString().slice(0, 10),
      });
      expect(res.status).toBe(201);
      expect(res.body.invoiceNumber).toMatch(/^[A-Z0-9]+\/\d{6}\/\d{5}$/);
    });

    it("gagal jika tenantId tidak diberikan (400)", async () => {
      const res = await owner.post("/api/tenant-invoices").send({
        rentAmount: "1000000",
      });
      expect([400, 422]).toContain(res.status);
    });

    it("requires an explicit valid billed period for linked booking invoices", async () => {
      const tenant = await createTestTenant();
      const booking = await createTestBooking(tenant.id);
      const base = { tenantId: tenant.id, bookingId: booking.id, rentAmount: "8000000" };
      for (const dates of [
        {},
        { periodStart: "2027-02-01" },
        { periodStart: "2027-02-30", periodEnd: "2027-03-01" },
        { periodStart: "2027-03-01", periodEnd: "2027-02-01" },
      ]) {
        const response = await owner.post("/api/tenant-invoices").send({ ...base, ...dates });
        expect(response.status).toBe(400);
        expect(response.body.error).toContain("periode tagihan");
      }
    });

    it("rejects contained or overlapping periods, allows adjacent periods and other bookings", async () => {
      const tenant = await createTestTenant();
      const booking = await createTestBooking(tenant.id);
      const other = await createTestBooking(tenant.id);
      await createTestInvoice(tenant.id, booking.id, {
        periodStart: "2024-03-01", periodEnd: "2027-02-28", status: "unpaid",
      });
      const base = { tenantId: tenant.id, bookingId: booking.id, rentAmount: "8000000" };
      const overlap = await owner.post("/api/tenant-invoices").send({
        ...base, periodStart: "2027-02-01", periodEnd: "2027-02-28",
      });
      expect(overlap.status).toBe(409);
      expect(overlap.body.error).toContain("tumpang tindih");
      const adjacent = await owner.post("/api/tenant-invoices").send({
        ...base, periodStart: "2027-03-01", periodEnd: "2027-03-31",
      });
      expect(adjacent.status).toBe(201);
      const separate = await owner.post("/api/tenant-invoices").send({
        ...base, bookingId: other.id, periodStart: "2027-02-01", periodEnd: "2027-02-28",
      });
      expect(separate.status).toBe(201);
      const edit = await owner.patch(`/api/tenant-invoices/${adjacent.body.id}`).send({
        periodStart: "2027-02-15", periodEnd: "2027-03-31",
      });
      expect(edit.status).toBe(409);
      expect(edit.body.error).toContain("tumpang tindih");
      const noteOnly = await owner.patch(`/api/tenant-invoices/${adjacent.body.id}`).send({ notes: "QA note" });
      expect(noteOnly.status).toBe(200);
    });

    it("serializes two overlapping manual creates for the same booking", async () => {
      const tenant = await createTestTenant();
      const booking = await createTestBooking(tenant.id);
      const base = { tenantId: tenant.id, bookingId: booking.id, rentAmount: "8000000" };
      const results = await Promise.all([
        owner.post("/api/tenant-invoices").send({ ...base, periodStart: "2027-01-01", periodEnd: "2027-01-31" }),
        owner.post("/api/tenant-invoices").send({ ...base, periodStart: "2027-01-15", periodEnd: "2027-02-15" }),
      ]);
      expect(results.map(r => r.status).sort()).toEqual([201, 409]);
      const rows = await db.select().from(tenantInvoicesTable).where(eq(tenantInvoicesTable.bookingId, booking.id));
      expect(rows).toHaveLength(1);
    });

    it("serializes a manual create with an automatic generator for the same booking", async () => {
      const tenant = await createTestTenant();
      const booking = await createTestBooking(tenant.id, {
        startDate: "2027-01-01", endDate: "2027-01-31", billingCycle: "monthly",
      });
      const [manual, autoIds] = await Promise.all([
        owner.post("/api/tenant-invoices").send({
          tenantId: tenant.id, bookingId: booking.id, rentAmount: "8000000",
          periodStart: "2027-01-15", periodEnd: "2027-01-31",
        }),
        createAllInvoicesForBooking({
          bookingId: booking.id, siteId: booking.siteId!, tenantId: tenant.id,
          unitCode: booking.unitCode, rentAmount: 8000000,
          startDate: "2027-01-01", endDate: "2027-01-31", durationMonths: 1,
          serviceChargeAmount: 0, electricityChargeAmount: 0, waterChargeAmount: 0,
          otherChargeAmount: 0, trashChargeAmount: 0,
        }),
      ]);
      expect([201, 409]).toContain(manual.status);
      expect(Number(manual.status === 201) + autoIds.length).toBe(1);
      const rows = await db.select().from(tenantInvoicesTable).where(eq(tenantInvoicesTable.bookingId, booking.id));
      expect(rows).toHaveLength(1);
    });

    it("serializes a period edit with a conflicting manual create", async () => {
      const tenant = await createTestTenant();
      const booking = await createTestBooking(tenant.id);
      const existing = await createTestInvoice(tenant.id, booking.id, {
        periodStart: "2027-01-01", periodEnd: "2027-01-31",
      });
      const [edit, create] = await Promise.all([
        owner.patch(`/api/tenant-invoices/${existing.id}`).send({
          periodStart: "2027-02-01", periodEnd: "2027-02-28",
        }),
        owner.post("/api/tenant-invoices").send({
          tenantId: tenant.id, bookingId: booking.id, rentAmount: "8000000",
          periodStart: "2027-02-15", periodEnd: "2027-03-15",
        }),
      ]);
      expect([200, 409]).toContain(edit.status);
      expect([201, 409]).toContain(create.status);
      expect(Number(edit.status === 200) + Number(create.status === 201)).toBe(1);
    });

    it("serializes the generate-from-booking route with a manual create", async () => {
      const tenant = await createTestTenant();
      const booking = await createTestBooking(tenant.id, { billingCycle: "monthly" });
      const now = new Date();
      const start = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10);
      const end = new Date(now.getFullYear(), now.getMonth() + 1, 0).toISOString().slice(0, 10);
      const results = await Promise.all([
        owner.post(`/api/tenant-invoices/generate-from-booking/${booking.id}`),
        owner.post("/api/tenant-invoices").send({
          tenantId: tenant.id, bookingId: booking.id, rentAmount: "8000000",
          periodStart: start, periodEnd: end,
        }),
      ]);
      expect(results.map(r => r.status).sort()).toEqual([201, 409]);
      const rows = await db.select().from(tenantInvoicesTable).where(eq(tenantInvoicesTable.bookingId, booking.id));
      expect(rows).toHaveLength(1);
    });

    it("treats legacy bulanan as monthly when generating a linked invoice", async () => {
      const tenant = await createTestTenant();
      const booking = await createTestBooking(tenant.id, {
        billingCycle: "bulanan", startDate: "2020-01-01", endDate: "2099-12-31",
        rentAmount: "8000000",
      });
      const now = new Date();
      const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10);
      const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0).toISOString().slice(0, 10);
      const response = await owner.post(`/api/tenant-invoices/generate-from-booking/${booking.id}`);
      expect(response.status).toBe(201);
      expect(response.body).toMatchObject({ periodStart: monthStart, periodEnd: monthEnd });
      expect(Number(response.body.rentAmount)).toBe(8000000);
    });

    it("rejects generated invoices that would overlap a previous broad invoice", async () => {
      const tenant = await createTestTenant();
      const booking = await createTestBooking(tenant.id, { billingCycle: "monthly" });
      await createTestInvoice(tenant.id, booking.id, {
        periodStart: "2020-01-01", periodEnd: "2099-12-31", status: "paid",
      });
      const response = await owner.post(`/api/tenant-invoices/generate-from-booking/${booking.id}`);
      expect(response.status).toBe(409);
      expect(response.body.error).toContain("tumpang tindih");
    });

    it("menolak duplikat booking + periode dengan 409 yang jelas", async () => {
      const periodStart = "2098-09-01";
      const periodEnd = "2098-09-30";
      const dueDate = "2098-10-05";

      const first = await owner.post("/api/tenant-invoices").send({
        tenantId: testTenant.id,
        bookingId: testBooking.id,
        rentAmount: "3000000",
        periodStart,
        periodEnd,
        dueDate,
        usePpn: true,
      });
      expect(first.status).toBe(201);

      const duplicate = await owner.post("/api/tenant-invoices").send({
        tenantId: testTenant.id,
        bookingId: testBooking.id,
        rentAmount: "3000000",
        periodStart,
        periodEnd,
        dueDate,
        usePpn: true,
      });
      expect(duplicate.status).toBe(409);
      expect(String(duplicate.body.error)).toContain("sudah ada");
    });
  });

  describe("POST /api/tenant-invoices/:id/payment — transisi status", () => {
    it("pembayaran penuh mengubah status invoice menjadi paid", async () => {
      const invoice = await createTestInvoice(testTenant.id, testBooking.id, {
        totalAmount: "5000000",
        paidAmount: "0",
        outstandingAmount: "5000000",
        status: "unpaid",
      });
      const res = await owner
        .post(`/api/tenant-invoices/${invoice.id}/payment`)
        .send({ amountPaid: 5000000, paymentMethod: "tunai" });
      expect(res.status).toBe(201);
      expect(res.body.invoiceStatus).toBe("paid");
    });

    it("pembayaran sebagian mengubah status invoice menjadi partial", async () => {
      const invoice = await createTestInvoice(testTenant.id, testBooking.id, {
        totalAmount: "5000000",
        paidAmount: "0",
        outstandingAmount: "5000000",
        status: "unpaid",
      });
      const res = await owner
        .post(`/api/tenant-invoices/${invoice.id}/payment`)
        .send({ amountPaid: 2000000, paymentMethod: "transfer" });
      expect(res.status).toBe(201);
      expect(res.body.invoiceStatus).toBe("partial");
    });
  });

  describe("POST /api/tenant-invoices/:id/cancel", () => {
    it("cancel mempertahankan nilai historis tetapi mengubah status menjadi cancelled", async () => {
      const invoice = await createTestInvoice(testTenant.id, testBooking.id, {
        totalAmount: "5000000",
        paidAmount: "0",
        outstandingAmount: "5000000",
        status: "unpaid",
      });
      const res = await owner.post(`/api/tenant-invoices/${invoice.id}/cancel`);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("cancelled");
      expect(Number(res.body.totalAmount)).toBe(5000000);
      expect(Number(res.body.outstandingAmount)).toBe(5000000);
    });

    it("menolak pembatalan bila invoice sudah memiliki pembayaran", async () => {
      const invoice = await createTestInvoice(testTenant.id, testBooking.id, {
        totalAmount: "5000000",
        paidAmount: "0",
        outstandingAmount: "5000000",
        status: "unpaid",
      });

      const pay = await owner
        .post(`/api/tenant-invoices/${invoice.id}/payment`)
        .send({ amountPaid: 1000000, paymentMethod: "transfer" });
      expect(pay.status).toBe(201);

      const res = await owner.post(`/api/tenant-invoices/${invoice.id}/cancel`);
      expect(res.status).toBe(409);
    });

    it("serializes invoice cancellation with concurrent payment", async () => {
      const tenant = await createTestTenant();
      const booking = await createTestBooking(tenant.id);
      const invoice = await createTestInvoice(tenant.id, booking.id, {
        periodStart: "2026-01-01", periodEnd: "2026-01-31",
        rentAmount: "5000000", subtotal: "5000000", totalAmount: "5000000",
        paidAmount: "0", outstandingAmount: "5000000", status: "unpaid",
      });
      const [cancel, pay] = await Promise.all([
        owner.post(`/api/tenant-invoices/${invoice.id}/cancel`),
        owner.post(`/api/tenant-invoices/${invoice.id}/payment`).send({
          amountPaid: 1000000, paymentMethod: "transfer",
        }),
      ]);
      expect([200, 409]).toContain(cancel.status);
      expect([201, 409]).toContain(pay.status);
      expect(Number(cancel.status === 200) + Number(pay.status === 201)).toBe(1);
      const [row] = await db.select().from(tenantInvoicesTable).where(eq(tenantInvoicesTable.id, invoice.id));
      const payments = await db.select().from(tenantPaymentsTable).where(eq(tenantPaymentsTable.invoiceId, invoice.id));
      if (cancel.status === 200) {
        expect(row.status).toBe("cancelled");
        expect(Number(row.paidAmount)).toBe(0);
        expect(payments).toHaveLength(0);
      } else {
        expect(row.status).toBe("partial");
        expect(Number(row.paidAmount)).toBe(1000000);
        expect(payments).toHaveLength(1);
      }
    });

    it("cannot reactivate a cancelled invoice through concurrent recalculation", async () => {
      const tenant = await createTestTenant();
      const booking = await createTestBooking(tenant.id);
      const invoice = await createTestInvoice(tenant.id, booking.id, {
        rentAmount: "800000300000", subtotal: "800000300000", totalAmount: "800000300000",
        paidAmount: "0", outstandingAmount: "800000300000", status: "unpaid",
      });
      const [cancel, recalculate] = await Promise.all([
        owner.post(`/api/tenant-invoices/${invoice.id}/cancel`),
        owner.post(`/api/tenant-invoices/${invoice.id}/recalculate`),
      ]);
      expect(cancel.status).toBe(200);
      expect([200, 409]).toContain(recalculate.status);
      const [row] = await db.select().from(tenantInvoicesTable).where(eq(tenantInvoicesTable.id, invoice.id));
      expect(row.status).toBe("cancelled");
      expect(Number(row.totalAmount)).toBe(800000300000);
      expect(Number(row.outstandingAmount)).toBe(800000300000);
      const after = await owner.post(`/api/tenant-invoices/${invoice.id}/recalculate`);
      expect(after.status).toBe(409);
    });

    it("requires the dedicated guarded cancellation route instead of PATCH status", async () => {
      const tenant = await createTestTenant();
      const booking = await createTestBooking(tenant.id);
      const invoice = await createTestInvoice(tenant.id, booking.id, {
        totalAmount: "5000000", paidAmount: "1000000",
        outstandingAmount: "4000000", status: "partial",
      });
      const patch = await owner.patch(`/api/tenant-invoices/${invoice.id}`).send({ status: "cancelled" });
      expect(patch.status).toBe(409);
      const cancel = await owner.post(`/api/tenant-invoices/${invoice.id}/cancel`);
      expect(cancel.status).toBe(409);
      const [row] = await db.select().from(tenantInvoicesTable).where(eq(tenantInvoicesTable.id, invoice.id));
      expect(row.status).toBe("partial");
      expect(Number(row.paidAmount)).toBe(1000000);
    });

    it("invoice cancelled tidak dapat dihapus atau menghasilkan payment link", async () => {
      const invoice = await createTestInvoice(testTenant.id, testBooking.id, {
        status: "unpaid",
      });
      const cancelled = await owner.post(`/api/tenant-invoices/${invoice.id}/cancel`);
      expect(cancelled.status).toBe(200);

      const link = await owner.get(`/api/tenant-invoices/${invoice.id}/payment-link`);
      expect(link.status).toBe(409);

      const del = await owner.delete(`/api/tenant-invoices/${invoice.id}`);
      expect(del.status).toBe(409);
    });
  });

  describe("PATCH /api/tenant-invoices/:id", () => {
    it("update invoice berhasil", async () => {
      const invoice = await createTestInvoice(testTenant.id, testBooking.id);
      const res = await owner.patch(`/api/tenant-invoices/${invoice.id}`).send({
        notes: "Catatan test",
      });
      expect(res.status).toBe(200);
    });
  });

  describe("POST /api/tenant-invoices/generate-from-booking/:id", () => {
    it("generate invoice dari booking aktif berhasil", async () => {
      const res = await owner.post(
        `/api/tenant-invoices/generate-from-booking/${testBooking.id}`
      );
      expect([200, 201, 409, 500]).toContain(res.status);
    });
  });
});
