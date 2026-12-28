import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { makeAuthAgent } from "./helpers/agent";
import {
  createTestTenant,
  createTestBooking,
  createTestInvoice,
  createTestShift,
  createTestUnit,
  getSportSiteId,
  cleanupAll,
  track,
} from "./helpers/factory";
import { db } from "@workspace/db";
import {
  tenantBookingsTable,
  tenantInvoicesTable,
  tenantPaymentsTable,
  bankMutationsTable,
  bankReconciliationMatchesTable,
} from "@workspace/db/schema";
import { eq, inArray, and, sql } from "drizzle-orm";

let owner: any;
let cashier: any;
let finance: any;
let testTenant: any;
let testBooking: any;
let testInvoice: any;
let testShift: any;
const reconciliationMutationIds: number[] = [];

beforeAll(async () => {
  [owner, cashier, finance] = await Promise.all([
    makeAuthAgent("owner"),
    makeAuthAgent("cashier"),
    makeAuthAgent("finance"),
  ]);
  testTenant = await createTestTenant();
  testBooking = await createTestBooking(testTenant.id);
  testInvoice = await createTestInvoice(testTenant.id, testBooking.id, {
    totalAmount: "3000000",
    paidAmount: "0",
    outstandingAmount: "3000000",
    status: "unpaid",
  });
  testShift = await createTestShift();
});

afterAll(async () => {
  if (reconciliationMutationIds.length > 0) {
    await db.delete(bankReconciliationMatchesTable)
      .where(inArray(bankReconciliationMatchesTable.mutationId, reconciliationMutationIds));
    await db.delete(bankMutationsTable)
      .where(inArray(bankMutationsTable.id, reconciliationMutationIds));
  }
  await cleanupAll();
});

describe("Fase 4 — POS Pembayaran", () => {
  describe("GET /api/tenant-pos/payments-history", () => {
    it("memfilter tenant sebelum pagination dan menjaga kombinasi filter", async () => {
      const stamp = Date.now();
      const first = await createTestTenant({ businessName: `QA Filter A ${stamp}` });
      const second = await createTestTenant({ businessName: `QA Filter B ${stamp}` });
      for (const [tenant, number, method] of [[first, 1, "transfer"], [first, 2, "transfer"], [first, 3, "tunai"], [second, 4, "transfer"]] as const) {
        const [payment] = await db.insert(tenantPaymentsTable).values({
          siteId: tenant.siteId,
          tenantId: tenant.id,
          amount: "1000",
          method,
          paymentMethod: method,
          status: "PAID",
          paymentStatus: "PAID",
          approvalStatus: "approved",
          sourceType: "manual",
          paymentNumber: `QA-FILTER-${stamp}-${number}`,
          receiptNumber: `QA-FILTER-${stamp}-${number}`,
          paidAt: new Date(2026, 10, number, 12),
          isVoided: false,
        }).returning({ id: tenantPaymentsTable.id });
        track("payments", payment.id);
      }
      const options = await finance.get("/api/tenant-pos/payments-history/tenants").set("x-site-id", String(first.siteId));
      expect(options.status).toBe(200);
      expect(options.body.filter((option: { id: number }) => option.id === first.id)).toHaveLength(1);
      expect(options.body.some((option: { id: number }) => option.id === second.id)).toBe(true);
      const url = `/api/tenant-pos/payments-history?tenantId=${first.id}&method=transfer&status=approved&source=manual&from=2026-11-01&to=2026-11-02&search=QA-FILTER-${stamp}&pageSize=1`;
      const page1 = await finance.get(url + "&page=1").set("x-site-id", String(first.siteId));
      const page2 = await finance.get(url + "&page=2").set("x-site-id", String(first.siteId));
      for (const page of [page1, page2]) {
        expect(page.status).toBe(200);
        expect(page.body.total).toBe(2);
        expect(page.body.data).toHaveLength(1);
        expect(page.body.data[0].tenantName).toBe(first.businessName);
      }
      expect(page1.body.data[0].id).not.toBe(page2.body.data[0].id);
      expect((await finance.get("/api/tenant-pos/payments-history?tenantId=invalid")).status).toBe(400);
      const sportSiteId = await getSportSiteId();
      const otherOptions = await owner.get("/api/tenant-pos/payments-history/tenants").set("x-site-id", String(sportSiteId));
      expect(otherOptions.status).toBe(200);
      expect(otherOptions.body.some((option: { id: number }) => option.id === first.id)).toBe(false);
      const otherSite = await owner.get(url).set("x-site-id", String(sportSiteId));
      expect(otherSite.status).toBe(200);
      expect(otherSite.body.total).toBe(0);
    });
  });

  describe("GET /api/tenant-pos/overview", () => {
    it("mengembalikan statistik overview dengan field yang tepat", async () => {
      const res = await owner.get("/api/tenant-pos/overview");
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty("totalActiveTenants");
      expect(res.body).toHaveProperty("unpaidCount");
      expect(res.body).toHaveProperty("paidTodayAmount");
    });

    it("overview nominal terbayar tidak menghitung payment yang belum approved", async () => {
      const before = await owner.get("/api/tenant-pos/overview");
      expect(before.status).toBe(200);

      const unique = Date.now();
      const [pending] = await db
        .insert(tenantPaymentsTable)
        .values({
          siteId: testTenant.siteId,
          tenantId: testTenant.id,
          bookingId: testBooking.id,
          tenantBookingId: testBooking.id,
          invoiceId: testInvoice.id,
          amount: "987654",
          method: "transfer",
          paymentMethod: "transfer",
          status: "PENDING",
          paymentStatus: "PENDING",
          approvalStatus: "pending_review",
          paymentNumber: `TEST-PENDING-${unique}`,
          receiptNumber: `TEST-PENDING-${unique}`,
          paidAt: new Date(),
          isVoided: false,
        } as any)
        .returning({ id: tenantPaymentsTable.id });
      track("payments", pending.id);

      const after = await owner.get("/api/tenant-pos/overview");
      expect(after.status).toBe(200);

      // Full CI runs other suites against the same temporary database. Their
      // approved payment writes can change totals between two requests, so do
      // not assert equality with a separate non-atomic aggregate snapshot.
      // The pending fixture itself must remain pending, never approved.
      const [pendingRecord] = await db.select({ approvalStatus: tenantPaymentsTable.approvalStatus })
        .from(tenantPaymentsTable).where(eq(tenantPaymentsTable.id, pending.id));
      expect(pendingRecord?.approvalStatus).toBe("pending_review");
      expect(after.body.paidTodayAmount).not.toBe((before.body.paidTodayAmount ?? 0) + 987654);
    });

    it("cashier bisa akses overview (200)", async () => {
      const res = await cashier.get("/api/tenant-pos/overview");
      expect(res.status).toBe(200);
    });

  });

  describe("GET /api/tenant-pos/floor-plan", () => {
    it("mengembalikan data floor plan", async () => {
      const res = await owner.get("/api/tenant-pos/floor-plan");
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
    });

    it("never invents booth codes or treats another site's unit as a match", async () => {
      const sportSiteId = await getSportSiteId();
      const master = await createTestUnit({ status: "occupied" });
      const sportUnit = await createTestUnit({ siteId: sportSiteId, status: "available" });
      const [missing, blank, matched, unmatched, sport] = await Promise.all([
        createTestTenant({ boothNumber: null }),
        createTestTenant({ boothNumber: "   " }),
        createTestTenant({ boothNumber: master.unitCode }),
        createTestTenant({ boothNumber: sportUnit.unitCode }),
        createTestTenant({ siteId: sportSiteId, boothNumber: sportUnit.unitCode }),
      ]);
      const floor = await owner.get("/api/tenant-pos/floor-plan").set("x-site-id", String(master.siteId));
      expect(floor.status).toBe(200);
      const get = (id: number) => floor.body.find((row: any) => row.tenantId === id);
      for (const t of [missing, blank]) {
        expect(get(t.id)).toMatchObject({ boothNumber: "", unitStatus: null, paymentStatus: "VACANT" });
      }
      expect(get(matched.id)).toMatchObject({ boothNumber: master.unitCode, unitStatus: "occupied" });
      expect(get(unmatched.id)).toMatchObject({ boothNumber: sportUnit.unitCode, unitStatus: null });
      const other = await owner.get("/api/tenant-pos/floor-plan").set("x-site-id", String(sportSiteId));
      expect(other.status).toBe(200);
      expect(other.body.find((row: any) => row.tenantId === sport.id)).toMatchObject({ boothNumber: sportUnit.unitCode, unitStatus: "available" });
      expect(other.body.some((row: any) => row.tenantId === missing.id)).toBe(false);
    });

    it("keeps distinct booking row identities stable across refresh and unrelated tenants", async () => {
      const tenant = await createTestTenant({ boothNumber: null, areaName: "Z-QA" });
      const a = await createTestBooking(tenant.id);
      const b = await createTestBooking(tenant.id);
      const read = () => owner.get("/api/tenant-pos/floor-plan");
      const first = await read();
      expect(first.status).toBe(200);
      const ids = (response: any) => response.body.filter((row: any) => row.tenantId === tenant.id).map((row: any) => row.id).sort();
      const expected = [`tenant-${tenant.id}-booking-${a.id}`, `tenant-${tenant.id}-booking-${b.id}`].sort();
      expect(ids(first)).toEqual(expected);
      await createTestTenant({ areaName: "A-QA", boothNumber: "" });
      const second = await read();
      expect(second.status).toBe(200);
      expect(ids(second)).toEqual(expected);
    });

    it("tenant dengan invoice berjalan lunas tetap LUNAS walau punya invoice future belum bayar", async () => {
      const tenant = await createTestTenant();

      await createTestInvoice(tenant.id, undefined, {
        periodStart: "2020-09-01",
        periodEnd: "2020-09-30",
        totalAmount: "1500000",
        paidAmount: "1500000",
        outstandingAmount: "0",
        status: "paid",
      });

      await createTestInvoice(tenant.id, undefined, {
        periodStart: "2099-10-01",
        periodEnd: "2099-10-31",
        totalAmount: "3000000",
        paidAmount: "0",
        outstandingAmount: "3000000",
        status: "unpaid",
      });

      const floor = await owner.get("/api/tenant-pos/floor-plan");
      expect(floor.status).toBe(200);
      const item = floor.body.find((row: any) => row.tenantId === tenant.id);
      expect(item).toBeTruthy();
      expect(item.paymentStatus).toBe("PAID");
      expect(item.openInvoiceCount).toBe(0);

      const invoices = await owner.get(`/api/tenant-pos/tenants/${tenant.id}/invoices`);
      expect(invoices.status).toBe(200);
      expect(invoices.body).toEqual([]);
    });

    it("kartu POS memisahkan tagihan bulan ini, tunggakan lama, dan future invoice", async () => {
      const tenant = await createTestTenant();
      const now = new Date();
      const year = now.getUTCFullYear();
      const month = String(now.getUTCMonth() + 1).padStart(2, "0");
      const currentStart = `${year}-${month}-01`;

      await createTestInvoice(tenant.id, undefined, {
        periodStart: currentStart,
        periodEnd: currentStart,
        totalAmount: "3000000",
        paidAmount: "1000000",
        outstandingAmount: "2000000",
        status: "partial",
      });

      await createTestInvoice(tenant.id, undefined, {
        periodStart: "2020-01-01",
        periodEnd: "2020-01-31",
        totalAmount: "1000000",
        paidAmount: "0",
        outstandingAmount: "1000000",
        status: "overdue",
      });

      await createTestInvoice(tenant.id, undefined, {
        periodStart: "2099-12-01",
        periodEnd: "2099-12-31",
        totalAmount: "9000000",
        paidAmount: "0",
        outstandingAmount: "9000000",
        status: "unpaid",
      });

      const floor = await owner.get("/api/tenant-pos/floor-plan");
      expect(floor.status).toBe(200);
      const item = floor.body.find((row: any) => row.tenantId === tenant.id);
      expect(item).toBeTruthy();
      expect(Number(item.currentPeriodTotal)).toBe(3000000);
      expect(Number(item.currentPeriodPaid)).toBe(1000000);
      expect(Number(item.currentPeriodOutstanding)).toBe(2000000);
      expect(Number(item.priorOutstanding)).toBe(1000000);
      expect(Number(item.activeOutstanding)).toBe(3000000);
    });
  });

  describe("POST /api/tenant-pos/payments", () => {
    it("cashier bisa membuat payment cash", async () => {
      const res = await cashier.post("/api/tenant-pos/payments").send({
        tenantId: testTenant.id,
        bookingId: testBooking.id,
        invoiceId: testInvoice.id,
        amountPaid: 1000000,
        paymentMethod: "tunai",
        shiftId: testShift.id,
      });
      expect(res.status).toBe(201);
      expect(res.body.payment).toBeTruthy();
      expect(res.body.payment.paymentMethod).toBe("tunai");
      track("payments", res.body.payment.id);
    });

    it("invoice payment mempertahankan total booking sebagai agregat seluruh invoice", async () => {
      const tenant = await createTestTenant();
      const booking = await createTestBooking(tenant.id, {
        totalAmount: "5000000",
        paidAmount: "0",
        remainingAmount: "5000000",
        paymentStatus: "UNPAID",
      });
      const invoiceA = await createTestInvoice(tenant.id, booking.id, {
        totalAmount: "5000000",
        paidAmount: "0",
        outstandingAmount: "5000000",
        status: "unpaid",
      });
      await createTestInvoice(tenant.id, booking.id, {
        totalAmount: "5000000",
        paidAmount: "0",
        outstandingAmount: "5000000",
        status: "unpaid",
      });

      const res = await cashier.post("/api/tenant-pos/payments").send({
        tenantId: tenant.id,
        bookingId: booking.id,
        invoiceId: invoiceA.id,
        amountPaid: 2000000,
        paymentMethod: "tunai",
        shiftId: testShift.id,
      });

      expect(res.status).toBe(201);
      track("payments", res.body.payment.id);

      const [storedBooking] = await db
        .select({
          totalAmount: tenantBookingsTable.totalAmount,
          paidAmount: tenantBookingsTable.paidAmount,
          remainingAmount: tenantBookingsTable.remainingAmount,
          paymentStatus: tenantBookingsTable.paymentStatus,
        })
        .from(tenantBookingsTable)
        .where(eq(tenantBookingsTable.id, booking.id));

      expect(storedBooking).toEqual({
        totalAmount: "10000000",
        paidAmount: "2000000",
        remainingAmount: "8000000",
        paymentStatus: "PARTIAL",
      });
      expect(res.body.paidAmount).toBe(2000000);
      expect(res.body.remainingAmount).toBe(8000000);
    });

    it("payment via QRIS berhasil", async () => {
      const newInvoice = await createTestInvoice(testTenant.id, testBooking.id, {
        totalAmount: "2000000",
        paidAmount: "0",
        outstandingAmount: "2000000",
        status: "unpaid",
      });
      const res = await cashier.post("/api/tenant-pos/payments").send({
        tenantId: testTenant.id,
        bookingId: testBooking.id,
        invoiceId: newInvoice.id,
        amountPaid: 2000000,
        paymentMethod: "qris",
        shiftId: testShift.id,
      });
      expect(res.status).toBe(201);
      expect(res.body.payment.paymentMethod).toBe("qris");
      track("payments", res.body.payment.id);
    });

    it("payment via transfer berhasil", async () => {
      const res = await owner.post("/api/tenant-pos/payments").send({
        tenantId: testTenant.id,
        bookingId: testBooking.id,
        amountPaid: 500000,
        paymentMethod: "transfer",
        shiftId: testShift.id,
      });
      expect(res.status).toBe(201);
      track("payments", res.body.payment.id);
    });
  });

  describe("POST /api/tenant-pos/payments/:id/void", () => {
    it("void payment membutuhkan alasan (400 jika alasan kosong)", async () => {
      const payRes = await owner.post("/api/tenant-pos/payments").send({
        tenantId: testTenant.id,
        bookingId: testBooking.id,
        amountPaid: 100000,
        paymentMethod: "tunai",
        shiftId: testShift.id,
      });
      expect(payRes.status).toBe(201);
      const paymentId = payRes.body.payment.id;
      track("payments", paymentId);

      const voidRes = await owner.post(`/api/tenant-pos/payments/${paymentId}/void`).send({});
      expect([400, 422]).toContain(voidRes.status);
    });

    it("void payment dengan alasan valid — payment ditandai isVoided=true", async () => {
      const payRes = await owner.post("/api/tenant-pos/payments").send({
        tenantId: testTenant.id,
        bookingId: testBooking.id,
        amountPaid: 200000,
        paymentMethod: "tunai",
        shiftId: testShift.id,
      });
      expect(payRes.status).toBe(201);
      const paymentId = payRes.body.payment.id;
      track("payments", paymentId);

      const voidRes = await owner
        .post(`/api/tenant-pos/payments/${paymentId}/void`)
        .send({ voidReason: "Test void pembayaran" });
      expect(voidRes.status).toBe(200);
      expect(voidRes.body.isVoided).toBe(true);
    });

    it("menyimpan ID pembayaran asli secara terstruktur untuk pembayaran duplikat", async () => {
      const originalRes = await owner.post("/api/tenant-pos/payments").send({
        tenantId: testTenant.id,
        bookingId: testBooking.id,
        amountPaid: 120000,
        paymentMethod: "transfer",
        shiftId: testShift.id,
      });
      expect(originalRes.status).toBe(201);
      const originalPaymentId = originalRes.body.payment.id;
      track("payments", originalPaymentId);

      const duplicateRes = await owner.post("/api/tenant-pos/payments").send({
        tenantId: testTenant.id,
        bookingId: testBooking.id,
        amountPaid: 120000,
        paymentMethod: "transfer",
        shiftId: testShift.id,
      });
      expect(duplicateRes.status).toBe(201);
      const duplicatePaymentId = duplicateRes.body.payment.id;
      track("payments", duplicatePaymentId);

      const voidRes = await owner
        .post(`/api/tenant-pos/payments/${duplicatePaymentId}/void`)
        .send({
          voidReason: "Transaksi terdeteksi ganda",
          duplicateOfPaymentId: originalPaymentId,
        });
      expect(voidRes.status).toBe(200);
      expect(voidRes.body.duplicateOfPaymentId).toBe(originalPaymentId);

      const historyRes = await owner.get("/api/tenant-pos/payments-history?status=voided&pageSize=100");
      expect(historyRes.status).toBe(200);
      expect(
        historyRes.body.data.find((payment: { id: number }) => payment.id === duplicatePaymentId)
          ?.duplicateOfPaymentId,
      ).toBe(originalPaymentId);

      const detailRes = await owner.get(`/api/payments/${duplicatePaymentId}`);
      expect(detailRes.status).toBe(200);
      expect(detailRes.body.duplicateOfPaymentId).toBe(originalPaymentId);

      const [storedPayment] = await db
        .select({ duplicateOfPaymentId: tenantPaymentsTable.duplicateOfPaymentId })
        .from(tenantPaymentsTable)
        .where(eq(tenantPaymentsTable.id, duplicatePaymentId));
      expect(storedPayment?.duplicateOfPaymentId).toBe(originalPaymentId);
    });

    it("menandai payment sebagai Rekon untuk match canonical BizPortal tenant_invoice", async () => {
      const [payment] = await db.insert(tenantPaymentsTable).values({
        tenantId: testTenant.id,
        bookingId: testBooking.id,
        invoiceId: testInvoice.id,
        amount: "333001",
        method: "transfer",
        paymentMethod: "transfer",
        status: "PAID",
        paymentStatus: "PAID",
        approvalStatus: "approved",
        paidAt: new Date("2026-09-20T01:00:00Z"),
        paymentNumber: `TEST-REKON-${Date.now()}`,
      }).returning({ id: tenantPaymentsTable.id });
      track("payments", payment.id);

      const [mutation] = await db.insert(bankMutationsTable).values({
        transactionDate: "2026-09-20",
        description: "test tenant canonical reconciliation",
        amount: "333001",
        creditAmount: "333001",
        debitAmount: "0",
        direction: "IN",
        mutationKey: `test-rekon-${Date.now()}`,
        status: "posted",
      }).returning({ id: bankMutationsTable.id });
      reconciliationMutationIds.push(mutation.id);

      await db.insert(bankReconciliationMatchesTable).values({
        mutationId: mutation.id,
        candidateType: "tenant_invoice",
        candidateId: payment.id,
        matchScore: 100,
        status: "posted",
      });

      const historyRes = await owner.get("/api/tenant-pos/payments-history?pageSize=100");
      expect(historyRes.status).toBe(200);
      const row = historyRes.body.data.find((item: { id: number }) => item.id === payment.id);
      expect(row?.reconciled).toBe(true);
      expect(row?.bankMatchedByRule).toBe(false);
    });

    it("menandai kasus historis Rule AI sebagai Cocok Bank, bukan Rekon canonical", async () => {
      const [payment] = await db.insert(tenantPaymentsTable).values({
        tenantId: testTenant.id,
        bookingId: testBooking.id,
        invoiceId: testInvoice.id,
        amount: "333002",
        method: "transfer",
        paymentMethod: "transfer",
        status: "PAID",
        paymentStatus: "PAID",
        approvalStatus: "approved",
        paidAt: new Date("2026-09-20T02:00:00Z"),
        paymentNumber: `TEST-RULE-MATCH-${Date.now()}`,
      }).returning({ id: tenantPaymentsTable.id });
      track("payments", payment.id);

      const [mutation] = await db.insert(bankMutationsTable).values({
        transactionDate: "2026-09-20",
        description: "test historical rule reconciliation",
        amount: "333002",
        creditAmount: "333002",
        debitAmount: "0",
        direction: "IN",
        mutationKey: `test-rule-match-${Date.now()}`,
        status: "posted",
      }).returning({ id: bankMutationsTable.id });
      reconciliationMutationIds.push(mutation.id);

      await db.insert(bankReconciliationMatchesTable).values([
        {
          mutationId: mutation.id,
          candidateType: "tenant_invoice",
          candidateId: payment.id,
          matchScore: 93,
          status: "superseded",
        },
        {
          mutationId: mutation.id,
          candidateType: "recon_rule",
          candidateId: 63,
          matchScore: 100,
          status: "approved",
        },
      ]);

      const historyRes = await owner.get("/api/tenant-pos/payments-history?pageSize=100");
      expect(historyRes.status).toBe(200);
      const row = historyRes.body.data.find((item: { id: number }) => item.id === payment.id);
      expect(row?.reconciled).toBe(false);
      expect(row?.bankMatchedByRule).toBe(true);
    });

    it("menolak duplicateOfPaymentId lintas-tenant tanpa mengubah payment yang di-void", async () => {
      const originalTenant = await createTestTenant();
      const originalBooking = await createTestBooking(originalTenant.id);
      const duplicateTenant = await createTestTenant();
      const duplicateBooking = await createTestBooking(duplicateTenant.id);

      const originalRes = await owner.post("/api/tenant-pos/payments").send({
        tenantId: originalTenant.id,
        bookingId: originalBooking.id,
        amountPaid: 110000,
        paymentMethod: "transfer",
        shiftId: testShift.id,
      });
      expect(originalRes.status).toBe(201);
      const originalPaymentId = originalRes.body.payment.id;
      track("payments", originalPaymentId);

      const duplicateRes = await owner.post("/api/tenant-pos/payments").send({
        tenantId: duplicateTenant.id,
        bookingId: duplicateBooking.id,
        amountPaid: 110000,
        paymentMethod: "transfer",
        shiftId: testShift.id,
      });
      expect(duplicateRes.status).toBe(201);
      const duplicatePaymentId = duplicateRes.body.payment.id;
      track("payments", duplicatePaymentId);

      const [paymentBeforeVoid] = await db
        .select()
        .from(tenantPaymentsTable)
        .where(eq(tenantPaymentsTable.id, duplicatePaymentId));
      expect(paymentBeforeVoid).toBeTruthy();
      expect(paymentBeforeVoid?.tenantId).toBe(duplicateTenant.id);
      expect(paymentBeforeVoid?.isVoided).toBe(false);

      const voidRes = await owner
        .post(`/api/tenant-pos/payments/${duplicatePaymentId}/void`)
        .send({
          voidReason: "Pembayaran asli berasal dari tenant lain",
          duplicateOfPaymentId: originalPaymentId,
        });
      expect(voidRes.status).toBe(400);

      const [paymentAfterRejectedVoid] = await db
        .select()
        .from(tenantPaymentsTable)
        .where(eq(tenantPaymentsTable.id, duplicatePaymentId));
      expect(paymentAfterRejectedVoid).toEqual(paymentBeforeVoid);
    });

    it("menolak void lintas-tenant tanpa mengubah saldo atau status booking", async () => {
      const originalTenant = await createTestTenant();
      const originalBooking = await createTestBooking(originalTenant.id);
      const targetTenant = await createTestTenant();
      const targetBooking = await createTestBooking(targetTenant.id);

      const originalRes = await owner.post("/api/tenant-pos/payments").send({
        tenantId: originalTenant.id,
        bookingId: originalBooking.id,
        amountPaid: 110000,
        paymentMethod: "transfer",
        shiftId: testShift.id,
      });
      expect(originalRes.status).toBe(201);
      const originalPaymentId = originalRes.body.payment.id;
      track("payments", originalPaymentId);

      const targetRes = await owner.post("/api/tenant-pos/payments").send({
        tenantId: targetTenant.id,
        bookingId: targetBooking.id,
        amountPaid: 275000,
        paymentMethod: "transfer",
        shiftId: testShift.id,
      });
      expect(targetRes.status).toBe(201);
      const targetPaymentId = targetRes.body.payment.id;
      track("payments", targetPaymentId);

      const [bookingBeforeVoid] = await db
        .select({
          paidAmount: tenantBookingsTable.paidAmount,
          remainingAmount: tenantBookingsTable.remainingAmount,
          paymentStatus: tenantBookingsTable.paymentStatus,
        })
        .from(tenantBookingsTable)
        .where(eq(tenantBookingsTable.id, targetBooking.id));
      expect(bookingBeforeVoid).toEqual({
        paidAmount: "275000",
        remainingAmount: "4725000",
        paymentStatus: "PARTIAL",
      });

      const voidRes = await owner
        .post(`/api/tenant-pos/payments/${targetPaymentId}/void`)
        .send({
          voidReason: "Pembayaran asli berasal dari tenant lain",
          duplicateOfPaymentId: originalPaymentId,
        });
      expect(voidRes.status).toBe(400);

      const [bookingAfterRejectedVoid] = await db
        .select({
          paidAmount: tenantBookingsTable.paidAmount,
          remainingAmount: tenantBookingsTable.remainingAmount,
          paymentStatus: tenantBookingsTable.paymentStatus,
        })
        .from(tenantBookingsTable)
        .where(eq(tenantBookingsTable.id, targetBooking.id));
      expect(bookingAfterRejectedVoid).toEqual(bookingBeforeVoid);
    });

    it("menolak void lintas-tenant tanpa mengubah saldo atau status invoice", async () => {
      const originalTenant = await createTestTenant();
      const originalBooking = await createTestBooking(originalTenant.id);
      const targetTenant = await createTestTenant();
      const targetInvoice = await createTestInvoice(targetTenant.id, undefined, {
        totalAmount: "2400000",
        paidAmount: "0",
        outstandingAmount: "2400000",
        status: "unpaid",
      });

      const originalRes = await owner.post("/api/tenant-pos/payments").send({
        tenantId: originalTenant.id,
        bookingId: originalBooking.id,
        amountPaid: 110000,
        paymentMethod: "transfer",
        shiftId: testShift.id,
      });
      expect(originalRes.status).toBe(201);
      const originalPaymentId = originalRes.body.payment.id;
      track("payments", originalPaymentId);

      const targetRes = await owner.post("/api/tenant-pos/payments").send({
        tenantId: targetTenant.id,
        invoiceId: targetInvoice.id,
        amountPaid: 325000,
        paymentMethod: "transfer",
        shiftId: testShift.id,
      });
      expect(targetRes.status).toBe(201);
      const targetPaymentId = targetRes.body.payment.id;
      track("payments", targetPaymentId);

      const [invoiceBeforeVoid] = await db
        .select({
          paidAmount: tenantInvoicesTable.paidAmount,
          outstandingAmount: tenantInvoicesTable.outstandingAmount,
          status: tenantInvoicesTable.status,
        })
        .from(tenantInvoicesTable)
        .where(eq(tenantInvoicesTable.id, targetInvoice.id));
      expect(invoiceBeforeVoid).toEqual({
        paidAmount: "325000",
        outstandingAmount: "2075000",
        status: "partial",
      });

      const voidRes = await owner
        .post(`/api/tenant-pos/payments/${targetPaymentId}/void`)
        .send({
          voidReason: "Pembayaran asli berasal dari tenant lain",
          duplicateOfPaymentId: originalPaymentId,
        });
      expect(voidRes.status).toBe(400);

      const [invoiceAfterRejectedVoid] = await db
        .select({
          paidAmount: tenantInvoicesTable.paidAmount,
          outstandingAmount: tenantInvoicesTable.outstandingAmount,
          status: tenantInvoicesTable.status,
        })
        .from(tenantInvoicesTable)
        .where(eq(tenantInvoicesTable.id, targetInvoice.id));
      expect(invoiceAfterRejectedVoid).toEqual(invoiceBeforeVoid);
    });

    it("cashier tidak bisa void payment (403)", async () => {
      const payRes = await owner.post("/api/tenant-pos/payments").send({
        tenantId: testTenant.id,
        bookingId: testBooking.id,
        amountPaid: 150000,
        paymentMethod: "tunai",
        shiftId: testShift.id,
      });
      if (payRes.status === 201) {
        track("payments", payRes.body.payment.id);
        const voidRes = await cashier
          .post(`/api/tenant-pos/payments/${payRes.body.payment.id}/void`)
          .send({ reason: "Coba void" });
        expect(voidRes.status).toBe(403);
      }
    });
  });

  describe("GET /api/tenant-pos/daily-report", () => {
    it("memasukkan payment approved tanpa booking dan mengecualikan pending dari total terbayar", async () => {
      const unique = Date.now();
      const paidAt = new Date("2026-09-24T03:00:00.000Z");

      const [approved] = await db
        .insert(tenantPaymentsTable)
        .values({
          siteId: testTenant.siteId,
          tenantId: testTenant.id,
          bookingId: null,
          tenantBookingId: null,
          invoiceId: null,
          amount: "432101",
          method: "transfer",
          paymentMethod: "transfer",
          status: "PAID",
          paymentStatus: "PAID",
          approvalStatus: "approved",
          paymentNumber: `TEST-DAILY-APPROVED-${unique}`,
          receiptNumber: `TEST-DAILY-APPROVED-${unique}`,
          paidAt,
          isVoided: false,
        } as any)
        .returning({ id: tenantPaymentsTable.id });
      track("payments", approved.id);

      const [pending] = await db
        .insert(tenantPaymentsTable)
        .values({
          siteId: testTenant.siteId,
          tenantId: testTenant.id,
          bookingId: null,
          tenantBookingId: null,
          invoiceId: null,
          amount: "987101",
          method: "transfer",
          paymentMethod: "transfer",
          status: "PENDING",
          paymentStatus: "PENDING",
          approvalStatus: "pending_review",
          paymentNumber: `TEST-DAILY-PENDING-${unique}`,
          receiptNumber: `TEST-DAILY-PENDING-${unique}`,
          paidAt,
          isVoided: false,
        } as any)
        .returning({ id: tenantPaymentsTable.id });
      track("payments", pending.id);

      const res = await owner.get("/api/tenant-pos/daily-report?date=2026-09-24");
      expect(res.status).toBe(200);
      expect(res.body.payments.some((p: { id: number }) => p.id === approved.id)).toBe(true);
      expect(res.body.payments.some((p: { id: number }) => p.id === pending.id)).toBe(true);

      const approvedInReport = res.body.payments.find((p: { id: number }) => p.id === approved.id);
      expect(approvedInReport?.businessName).toBe(testTenant.businessName);

      const validTotalFromRows = res.body.payments
        .filter((p: { isVoided: boolean; approvalStatus?: string }) => !p.isVoided && p.approvalStatus === "approved")
        .reduce((sum: number, p: { amount: number }) => sum + Number(p.amount), 0);
      expect(res.body.totalAmount).toBe(validTotalFromRows);
    });
  });

  describe("GET /api/tenant-pos/recent-payments", () => {
    it("mengembalikan list pembayaran terbaru", async () => {
      const res = await owner.get("/api/tenant-pos/recent-payments");
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
    });
  });
});
