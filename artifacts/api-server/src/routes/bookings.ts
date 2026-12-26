import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import {
  tenantBookingsTable,
  tenantsTable,
  tenantInvoicesTable,
  waLogsTable,
  insertTenantBookingSchema,
  mallSitesTable,
  companiesTable,
} from "@workspace/db/schema";
import { eq, and, ne, lt, lte, gte, or, sql } from "drizzle-orm";
import { requireAnyRole } from "../middlewares/auth";
import { siteScope, isConcreteSite, newRecordSite, retainsRecordSite, matchingTenantSite } from "../lib/tenant-site-scope";
import { logAudit } from "../lib/audit";
import { sseBroker } from "../lib/sse-broker";
import { getStorageObjectPath, getStoragePrivateUrl } from "../lib/supabase-storage";
import {
  sendBookingConfirmation,
  sendContractActivated,
  sendContractExpiringSoon,
  sendContractTerminated,
  sendCalonTenantUnitAvailable,
  getSiteCompanyName,
} from "../lib/whatsapp";
import { z } from "zod";
import { createAllInvoicesForBooking, countContractBillingPeriods } from "../lib/auto-invoice";
import { runInvoiceNotificationCheck } from "../lib/overdue-scheduler";

import { getSiteCompanyMapping, retainsRecordCompany } from "../lib/tenant-company-relation";

import { type ContractWindowTx, ContractWindowError, lockContractSite, checkContractOverlap } from "../lib/contract-window";

const router: IRouter = Router();

router.use("/bookings", requireAnyRole("owner", "admin", "finance"));

const NUMERIC_FIELDS = [
  "rentAmount","depositAmount","serviceChargeAmount","electricityChargeAmount",
  "waterChargeAmount","trashChargeAmount","totalAmount","paidAmount","remainingAmount","price",
  "monthlyPrice","yearlyPrice","totalPrice",
];

function coerceNumericFields(body: Record<string, unknown>): Record<string, unknown> {
  const out = { ...body };
  for (const field of NUMERIC_FIELDS) {
    if (field in out && out[field] !== null && out[field] !== undefined && out[field] !== "") {
      out[field] = String(out[field]);
    }
  }
  return out;
}

const bookingSelect = {
  id: tenantBookingsTable.id,
  siteId: tenantBookingsTable.siteId,
  companyId: tenantBookingsTable.companyId,
  tenantId: tenantBookingsTable.tenantId,
  tenantName: tenantsTable.businessName,
  boothNumber: tenantsTable.boothNumber,
  areaName: tenantsTable.areaName,
  orderNumber: tenantBookingsTable.orderNumber,
  contractNumber: tenantBookingsTable.contractNumber,
  bookingType: tenantBookingsTable.bookingType,
  unitCode: tenantBookingsTable.unitCode,
  floor: tenantBookingsTable.floor,
  startDate: tenantBookingsTable.startDate,
  endDate: tenantBookingsTable.endDate,
  durationMonths: tenantBookingsTable.durationMonths,
  billingCycle: tenantBookingsTable.billingCycle,
  rentAmount: tenantBookingsTable.rentAmount,
  depositAmount: tenantBookingsTable.depositAmount,
  serviceChargeAmount: tenantBookingsTable.serviceChargeAmount,
  electricityChargeAmount: tenantBookingsTable.electricityChargeAmount,
  waterChargeAmount: tenantBookingsTable.waterChargeAmount,
  trashChargeAmount: tenantBookingsTable.trashChargeAmount,
  price: tenantBookingsTable.price,
  totalPrice: tenantBookingsTable.totalPrice,
  monthlyPrice: tenantBookingsTable.monthlyPrice,
  totalAmount: tenantBookingsTable.totalAmount,
  paidAmount: tenantBookingsTable.paidAmount,
  remainingAmount: tenantBookingsTable.remainingAmount,
  paymentStatus: tenantBookingsTable.paymentStatus,
  contractStatus: tenantBookingsTable.contractStatus,
  status: tenantBookingsTable.status,
  bookingStatus: tenantBookingsTable.bookingStatus,
  dueDate: tenantBookingsTable.dueDate,
  periodLabel: tenantBookingsTable.periodLabel,
  paymentPeriodType: tenantBookingsTable.paymentPeriodType,
  periodStartMonth: tenantBookingsTable.periodStartMonth,
  periodStartYear: tenantBookingsTable.periodStartYear,
  periodEndMonth: tenantBookingsTable.periodEndMonth,
  periodEndYear: tenantBookingsTable.periodEndYear,
  totalMonths: tenantBookingsTable.totalMonths,
  adminNotes: tenantBookingsTable.adminNotes,
  notes: tenantBookingsTable.notes,
  documentUrl: tenantBookingsTable.documentUrl,
  createdAt: tenantBookingsTable.createdAt,
  updatedAt: tenantBookingsTable.updatedAt,
} as const;

function withPrivateContractDocument<T extends { documentUrl?: string | null }>(row: T): T {
  const documentPath = row.documentUrl
    ? getStorageObjectPath(row.documentUrl, "contract-docs")
    : null;
  return {
    ...row,
    documentUrl: documentPath ? getStoragePrivateUrl("contract-docs", documentPath) : row.documentUrl,
  };
}

function computeContractStatus(row: {
  contractStatus: string | null;
  startDate: string | null;
  endDate: string | null;
}): string {
  const stored = row.contractStatus ?? "draft";
  if (stored === "terminated") return "terminated";
  if (!row.endDate) return stored;

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const end = new Date(row.endDate);
  end.setHours(0, 0, 0, 0);

  if (end < today) return "expired";

  const daysUntilEnd = Math.ceil((end.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
  if (stored === "active" && daysUntilEnd <= 30) return "expiring_soon";

  return stored;
}

const contractValidationSchema = z.object({
  tenantId: z.number().int().positive({ message: "Tenant wajib dipilih" }),
  startDate: z.string().min(1, { message: "Tanggal mulai wajib diisi" }),
  endDate: z.string().min(1, { message: "Tanggal selesai wajib diisi" }),
  rentAmount: z.union([z.string(), z.number()]).optional().nullable(),
}).passthrough().superRefine((val, ctx) => {
  if (val.startDate && val.endDate && val.endDate <= val.startDate) {
    ctx.addIssue({ code: "custom", message: "Tanggal selesai tidak boleh sebelum tanggal mulai", path: ["endDate"] });
  }
  if (val.rentAmount !== undefined && val.rentAmount !== null && val.rentAmount !== "") {
    const num = Number(val.rentAmount);
    if (!isNaN(num) && num < 0) {
      ctx.addIssue({ code: "custom", message: "Harga sewa tidak boleh minus", path: ["rentAmount"] });
    }
  }
});

async function syncTenantContractWindow(tx: ContractWindowTx, params: {
  tenantId: number;
  siteId: number | null;
  startDate: string | null | undefined;
  endDate: string | null | undefined;
  contractStatus: string | null | undefined;
}): Promise<void> {
  if (!isConcreteSite(params.siteId) || !params.startDate || !params.endDate) return;
  if (!["active", "expiring_soon"].includes(params.contractStatus ?? "")) return;

  await tx
    .update(tenantsTable)
    .set({
      contractStartDate: params.startDate,
      contractEndDate: params.endDate,
      updatedAt: new Date(),
    })
    .where(and(eq(tenantsTable.id, params.tenantId), eq(tenantsTable.siteId, params.siteId)));
}

// ─── GET /bookings/next-contract-number ──────────────────────────────────────
// Generate nomor kontrak berikutnya secara sekuensial.
// Format: <KODE_PERUSAHAAN>/<TAHUN>/<NNN>  e.g. ERA/2026/001 atau SCT/2026/002
// Kode perusahaan diambil dari companies.company_code (via mall_sites.company_id).
// Fallback: companies.code → "KTR"
router.get("/bookings/next-contract-number", async (req, res) => {
  const year = new Date().getFullYear();

  // Cari kode perusahaan berdasarkan site aktif
  let companyCode = "KTR";
  try {
    if (req.siteId > 0) {
      const siteRows = await db
        .select({
          companyCode: companiesTable.companyCode,
          code: companiesTable.code,
        })
        .from(mallSitesTable)
        .leftJoin(companiesTable, eq(companiesTable.id, mallSitesTable.companyId))
        .where(eq(mallSitesTable.id, req.siteId))
        .limit(1);
      const co = siteRows[0];
      if (co) {
        companyCode = (co.companyCode ?? co.code ?? "KTR").toUpperCase();
      }
    }
  } catch {
    // fallback ke KTR jika query gagal
  }

  const prefix = `${companyCode}/${year}/`;
  try {
    const result = await db.execute(sql`
      SELECT contract_number
      FROM tenant_bookings
      WHERE contract_number LIKE ${prefix + "%"}
        AND LENGTH(contract_number) = ${prefix.length + 3}
      ORDER BY contract_number DESC
      LIMIT 1
    `);
    const rows = (result as unknown as { rows: { contract_number: string | null }[] }).rows;
    const last = rows[0]?.contract_number ?? null;
    let nextSeq = 1;
    if (last) {
      const seqPart = last.slice(prefix.length);
      const seq = parseInt(seqPart, 10);
      if (!isNaN(seq)) nextSeq = seq + 1;
    }
    const contractNumber = `${prefix}${String(nextSeq).padStart(3, "0")}`;
    res.json({ contractNumber });
  } catch (err) {
    req.log.error(err, "Failed to generate contract number");
    res.status(500).json({ error: "Gagal generate nomor kontrak" });
  }
});

router.get("/bookings", async (req, res) => {
  try {
    const siteId = req.siteId;
    // Filter by site: siteId=0 berarti "Semua" (ALL mode), tampilkan semua
    // siteId>0 berarti site spesifik — filter ketat, termasuk untuk owner

    const rows = await db
      .select(bookingSelect)
      .from(tenantBookingsTable)
      .leftJoin(tenantsTable, and(eq(tenantBookingsTable.tenantId, tenantsTable.id), eq(tenantBookingsTable.siteId, tenantsTable.siteId)))
      .where(siteScope(tenantBookingsTable.siteId, siteId))
      .orderBy(tenantBookingsTable.id);

    const enriched = rows.map((r) => ({
      ...withPrivateContractDocument(r),
      contractStatus: computeContractStatus(r),
    }));

    res.json(enriched);
  } catch (err) {
    req.log.error(err, "Failed to list bookings");
    res.status(500).json({ error: "Gagal mengambil data booking" });
  }
});

router.post("/bookings", async (req, res) => {
  const extraValidation = contractValidationSchema.safeParse(req.body);
  if (!extraValidation.success) {
    const msg = extraValidation.error.issues.map((i) => i.message).join("; ");
    res.status(400).json({ error: msg });
    return;
  }

  const bodyWithSite = req.siteId > 0 ? { ...req.body, siteId: req.siteId } : req.body;
  const coerced = coerceNumericFields(bodyWithSite);
  const parsed = insertTenantBookingSchema.safeParse(coerced);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => i.message).join("; ");
    res.status(400).json({ error: msg });
    return;
  }

  const autoOrderNumber = `ORD-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  try {
    const [tenant] = await db.select({ siteId: tenantsTable.siteId, companyId: tenantsTable.companyId }).from(tenantsTable)
      .where(and(eq(tenantsTable.id, parsed.data.tenantId), siteScope(tenantsTable.siteId, req.siteId))).limit(1);
    if (!tenant) { res.status(404).json({ error: "Tenant tidak ditemukan pada lokasi aktif" }); return; }
    const siteId = newRecordSite(req.siteId, parsed.data.siteId ?? tenant.siteId);
    if (!matchingTenantSite(tenant.siteId, siteId) || siteId === null) {
      res.status(400).json({ error: "Lokasi booking harus sama dengan lokasi tenant" });
      return;
    }
    const site = await getSiteCompanyMapping(siteId);
    if (!site || site.companyId == null) {
      res.status(409).json({ error: "Perusahaan belum ditetapkan pada master lokasi" });
      return;
    }
    if ((parsed.data.companyId != null && parsed.data.companyId !== site.companyId)
        || (tenant.companyId != null && tenant.companyId !== site.companyId)) {
      res.status(400).json({ error: "Perusahaan booking tidak sesuai master lokasi" });
      return;
    }
    const data = {
      ...parsed.data,
      siteId,
      companyId: site.companyId,
      orderNumber: parsed.data.orderNumber?.trim() || autoOrderNumber,
    };

    const { booking, withTenant } = await db.transaction(async tx => {
      await lockContractSite(tx, siteId);
      const [stillTenant] = await tx.select({ id: tenantsTable.id }).from(tenantsTable)
        .where(and(eq(tenantsTable.id, data.tenantId), eq(tenantsTable.siteId, siteId))).for("update");
      if (!stillTenant) throw new ContractWindowError(404, "Tenant tidak ditemukan pada lokasi aktif");
      if (data.unitCode && data.startDate && data.endDate &&
          await checkContractOverlap(tx, data.unitCode, data.startDate, data.endDate, siteId)) {
        throw new ContractWindowError(409, "Unit sudah dibooking pada periode yang sama");
      }
      const [booking] = await tx.insert(tenantBookingsTable).values(data).returning();
      await syncTenantContractWindow(tx, {
        tenantId: booking.tenantId, siteId: booking.siteId,
        startDate: booking.startDate, endDate: booking.endDate, contractStatus: booking.contractStatus,
      });
      const [withTenant] = await tx.select(bookingSelect).from(tenantBookingsTable)
        .leftJoin(tenantsTable, and(eq(tenantBookingsTable.tenantId, tenantsTable.id), eq(tenantBookingsTable.siteId, tenantsTable.siteId)))
        .where(eq(tenantBookingsTable.id, booking.id));
      return { booking, withTenant };
    });

    logAudit(req, {
      action: "create_booking",
      entityType: "booking",
      entityId: booking.id,
      afterData: withTenant,
    });

    sseBroker.publish("booking_updated", { bookingId: booking.id });
    res.status(201).json({ ...withPrivateContractDocument(withTenant), contractStatus: computeContractStatus(withTenant) });

    // Auto-buat invoice untuk seluruh periode jika kontrak langsung aktif — fire-and-forget
    if (data.contractStatus === "active" && data.startDate && Number(data.rentAmount ?? 0) > 0) {
      const startDate = data.startDate;
      const endDate = data.endDate ?? null;
      const boundedPeriods = endDate
        ? countContractBillingPeriods(startDate, endDate)
        : null;
      const durMonths = data.durationMonths
        ? Math.max(1, boundedPeriods ? Math.min(data.durationMonths, boundedPeriods) : data.durationMonths)
        : Math.max(1, boundedPeriods ?? 1);
      void createAllInvoicesForBooking({
        bookingId: booking.id,
        siteId: data.siteId ?? req.siteId,
        tenantId: data.tenantId,
        unitCode: data.unitCode ?? null,
        rentAmount: Number(data.rentAmount),
        startDate,
        endDate,
        durationMonths: Math.max(1, durMonths),
        serviceChargeAmount: data.serviceChargeAmount !== undefined ? Number(data.serviceChargeAmount) : undefined,
        electricityChargeAmount: data.electricityChargeAmount !== undefined ? Number(data.electricityChargeAmount) : undefined,
        waterChargeAmount: data.waterChargeAmount !== undefined ? Number(data.waterChargeAmount) : undefined,
        trashChargeAmount: data.trashChargeAmount !== undefined ? Number(data.trashChargeAmount) : undefined,
      }).then((invoiceIds) => {
        if (invoiceIds.length > 0) {
          req.log.info({ bookingId: booking.id, invoiceIds }, "[bookings] Auto-invoice dibuat, mengirim notifikasi WA tagihan...");
          return runInvoiceNotificationCheck();
        }
        return;
      }).catch((err) => {
        req.log.warn({ err }, "[bookings] Auto-invoice (POST) gagal");
      });
    }

    // Kirim notifikasi WA ke tenant — fire-and-forget, tidak memblokir response
    if (withTenant) {
      const [tenant] = await db
        .select({ phone: tenantsTable.phone, ownerName: tenantsTable.ownerName })
        .from(tenantsTable)
        .where(and(eq(tenantsTable.id, withTenant.tenantId!), siteScope(tenantsTable.siteId, withTenant.siteId ?? -1)));

      const phone = tenant?.phone;
      if (phone) {
        getSiteCompanyName(withTenant.siteId ?? null).then(companyName =>
          sendBookingConfirmation({
            ownerName: tenant.ownerName ?? withTenant.tenantName ?? "Tenant",
            businessName: withTenant.tenantName ?? "-",
            orderNumber: withTenant.orderNumber ?? "",
            contractNumber: withTenant.contractNumber,
            unitCode: withTenant.unitCode ?? "-",
            floor: withTenant.floor,
            startDate: withTenant.startDate ?? "",
            endDate: withTenant.endDate ?? "",
            durationMonths: withTenant.durationMonths,
            rentAmount: withTenant.rentAmount ?? "0",
            totalAmount: withTenant.totalAmount,
            dueDate: withTenant.dueDate,
            phone,
            companyName,
          })
        ).then(async (result) => {
          try {
            await db.insert(waLogsTable).values({
              siteId: withTenant.siteId ?? null,
              tenantId: withTenant.tenantId ?? null,
              invoiceId: null,
              phone,
              messageType: "booking_confirmation",
              status: result.skipped ? "skipped" : result.ok ? "sent" : "failed",
              errorMessage: result.error ?? null,
              sentBy: (req.user as { email?: string } | undefined)?.email ?? null,
            });
          } catch { /* jangan gagalkan jika logging error */ }
        }).catch(() => { /* abaikan error WA */ });
      }
    }
  } catch (err) {
    if (err instanceof ContractWindowError) { res.status(err.status).json({ error: err.message }); return; }
    req.log.error(err, "Failed to create booking");
    res.status(500).json({ error: "Gagal membuat kontrak" });
  }
});

router.get("/bookings/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2147483647) {
    res.status(400).json({ error: "ID tidak valid" });
    return;
  }
  try {
    const condition = and(eq(tenantBookingsTable.id, id), siteScope(tenantBookingsTable.siteId, req.siteId));

    const [row] = await db
      .select(bookingSelect)
      .from(tenantBookingsTable)
      .leftJoin(tenantsTable, and(eq(tenantBookingsTable.tenantId, tenantsTable.id), eq(tenantBookingsTable.siteId, tenantsTable.siteId)))
      .where(condition);

    if (!row) {
      res.status(404).json({ error: "Kontrak tidak ditemukan" });
      return;
    }
    res.json({ ...withPrivateContractDocument(row), contractStatus: computeContractStatus(row) });
  } catch (err) {
    req.log.error(err, "Failed to get booking");
    res.status(500).json({ error: "Gagal mengambil kontrak" });
  }
});

router.put("/bookings/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2147483647) {
    res.status(400).json({ error: "ID tidak valid" });
    return;
  }

  const extraValidation = contractValidationSchema.safeParse(req.body);
  if (!extraValidation.success) {
    const msg = extraValidation.error.issues.map((i) => i.message).join("; ");
    res.status(400).json({ error: msg });
    return;
  }

  const coerced2 = coerceNumericFields(req.body);
  const parsed = insertTenantBookingSchema.safeParse(coerced2);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => i.message).join("; ");
    res.status(400).json({ error: msg });
    return;
  }

  try {
    const condition = and(eq(tenantBookingsTable.id, id), siteScope(tenantBookingsTable.siteId, req.siteId));
    const [scope] = await db.select({ siteId: tenantBookingsTable.siteId }).from(tenantBookingsTable).where(condition);
    if (!scope) { res.status(404).json({ error: "Kontrak tidak ditemukan" }); return; }
    if (!isConcreteSite(scope.siteId) || !retainsRecordSite(scope.siteId, parsed.data.siteId)) {
      res.status(400).json({ error: "Lokasi booking tidak dapat diubah melalui edit kontrak" }); return;
    }
    const siteId = scope.siteId;
    const { before, withTenant } = await db.transaction(async tx => {
      await lockContractSite(tx, siteId);
      const [before] = await tx.select(bookingSelect).from(tenantBookingsTable)
        .leftJoin(tenantsTable, and(eq(tenantBookingsTable.tenantId, tenantsTable.id), eq(tenantBookingsTable.siteId, tenantsTable.siteId)))
        .where(and(condition, eq(tenantBookingsTable.siteId, siteId)));
      if (!before) throw new ContractWindowError(404, "Kontrak tidak ditemukan");
      const [tenant] = await tx.select({ siteId: tenantsTable.siteId }).from(tenantsTable)
        .where(and(eq(tenantsTable.id, parsed.data.tenantId), eq(tenantsTable.siteId, siteId))).for("update");
      if (!tenant) throw new ContractWindowError(404, "Tenant tidak ditemukan pada lokasi kontrak");
      if (!retainsRecordCompany(before.companyId, parsed.data.companyId)) {
        throw new ContractWindowError(400, "Relasi perusahaan booking memerlukan rekonsiliasi terpisah");
      }
      const { companyId: _companyId, ...changes } = parsed.data;
      const data = { ...changes, siteId };
      if (data.unitCode && data.startDate && data.endDate &&
          await checkContractOverlap(tx, data.unitCode, data.startDate, data.endDate, siteId, id)) {
        throw new ContractWindowError(409, "Unit sudah dibooking pada periode yang sama");
      }
      const [updated] = await tx.update(tenantBookingsTable).set({ ...data, updatedAt: new Date() })
        .where(and(condition, eq(tenantBookingsTable.siteId, siteId))).returning();
      if (!updated) throw new ContractWindowError(404, "Kontrak tidak ditemukan");
      await syncTenantContractWindow(tx, {
        tenantId: updated.tenantId, siteId: updated.siteId,
        startDate: updated.startDate, endDate: updated.endDate, contractStatus: updated.contractStatus,
      });
      const [withTenant] = await tx.select(bookingSelect).from(tenantBookingsTable)
        .leftJoin(tenantsTable, and(eq(tenantBookingsTable.tenantId, tenantsTable.id), eq(tenantBookingsTable.siteId, tenantsTable.siteId)))
        .where(eq(tenantBookingsTable.id, id));
      return { before, withTenant };
    });

    await logAudit(req, {
      action: "update_booking",
      entityType: "booking",
      entityId: id,
      beforeData: before,
      afterData: withTenant,
    });

    sseBroker.publish("booking_updated", { bookingId: id });
    res.json({ ...withPrivateContractDocument(withTenant), contractStatus: computeContractStatus(withTenant) });

    // Notifikasi WA saat status kontrak berubah — fire-and-forget
    const newStatus = computeContractStatus(withTenant);
    const oldStatus = before ? computeContractStatus(before) : null;
    const statusChanged = newStatus !== oldStatus;
    if (statusChanged && withTenant) {
      const [tenant] = await db
        .select({ phone: tenantsTable.phone, ownerName: tenantsTable.ownerName })
        .from(tenantsTable)
        .where(and(eq(tenantsTable.id, withTenant.tenantId!), siteScope(tenantsTable.siteId, withTenant.siteId ?? -1)));
      const phone = tenant?.phone;
      if (phone) {
        const sentBy = (req.user as { email?: string } | undefined)?.email ?? null;
        let waPromise: Promise<import("../lib/whatsapp").WaResult> | null = null;
        let msgType = "";
        const contractCompanyName = await getSiteCompanyName(withTenant.siteId ?? null);

        if (newStatus === "active" && oldStatus !== "active") {
          msgType = "contract_activated";
          waPromise = sendContractActivated({
            ownerName: tenant.ownerName ?? withTenant.tenantName ?? "Tenant",
            businessName: withTenant.tenantName ?? "-",
            contractNumber: withTenant.contractNumber,
            orderNumber: withTenant.orderNumber ?? "",
            unitCode: withTenant.unitCode ?? "-",
            floor: withTenant.floor,
            startDate: withTenant.startDate ?? "",
            endDate: withTenant.endDate ?? "",
            phone,
            companyName: contractCompanyName,
          });
        } else if (newStatus === "expiring_soon" && oldStatus !== "expiring_soon") {
          msgType = "contract_expiring_soon";
          const daysLeft = withTenant.endDate
            ? Math.ceil((new Date(withTenant.endDate).getTime() - Date.now()) / 86400000)
            : 30;
          waPromise = sendContractExpiringSoon({
            ownerName: tenant.ownerName ?? withTenant.tenantName ?? "Tenant",
            businessName: withTenant.tenantName ?? "-",
            contractNumber: withTenant.contractNumber,
            orderNumber: withTenant.orderNumber ?? "",
            unitCode: withTenant.unitCode ?? "-",
            endDate: withTenant.endDate ?? "",
            daysLeft: Math.max(1, daysLeft),
            phone,
            companyName: contractCompanyName,
          });
        }

        if (waPromise && msgType) {
          waPromise.then(async (result) => {
            try {
              await db.insert(waLogsTable).values({
                siteId: withTenant.siteId ?? null,
                tenantId: withTenant.tenantId ?? null,
                invoiceId: null,
                phone,
                messageType: msgType,
                status: result.skipped ? "skipped" : result.ok ? "sent" : "failed",
                errorMessage: result.error ?? null,
                sentBy,
              });
            } catch { /* abaikan error logging */ }
          }).catch(() => {});
        }
      }
    }

    // Auto-buat invoice jika booking baru diaktifkan — fire-and-forget
    if (newStatus === "active" && oldStatus !== "active" && withTenant) {
      const startDate = withTenant.startDate;
      const endDate = withTenant.endDate ?? null;
      const rentAmt = Number(withTenant.rentAmount ?? 0);
      if (startDate && rentAmt > 0) {
        const boundedPeriods = endDate
          ? countContractBillingPeriods(startDate, endDate)
          : null;
        const durMonths = withTenant.durationMonths
          ? Math.max(1, boundedPeriods ? Math.min(withTenant.durationMonths, boundedPeriods) : withTenant.durationMonths)
          : Math.max(1, boundedPeriods ?? 1);
        void createAllInvoicesForBooking({
          bookingId: withTenant.id,
          siteId: withTenant.siteId ?? req.siteId,
          tenantId: withTenant.tenantId!,
          unitCode: withTenant.unitCode ?? null,
          rentAmount: rentAmt,
          startDate,
          endDate,
          durationMonths: Math.max(1, durMonths),
          serviceChargeAmount: withTenant.serviceChargeAmount != null ? Number(withTenant.serviceChargeAmount) : undefined,
          electricityChargeAmount: withTenant.electricityChargeAmount != null ? Number(withTenant.electricityChargeAmount) : undefined,
          waterChargeAmount: withTenant.waterChargeAmount != null ? Number(withTenant.waterChargeAmount) : undefined,
          trashChargeAmount: withTenant.trashChargeAmount != null ? Number(withTenant.trashChargeAmount) : undefined,
        }).then((invoiceIds) => {
          if (invoiceIds.length > 0) {
            req.log.info({ bookingId: withTenant.id, invoiceIds }, "[bookings] Auto-invoice dibuat (PUT aktifkan), mengirim WA tagihan...");
            return runInvoiceNotificationCheck();
          }
          return;
        }).catch((err) => {
          req.log.warn({ err }, "[bookings] Auto-invoice (PUT) gagal");
        });
      }
    }
  } catch (err) {
    if (err instanceof ContractWindowError) { res.status(err.status).json({ error: err.message }); return; }
    req.log.error(err, "Failed to update booking");
    res.status(500).json({ error: "Gagal memperbarui kontrak" });
  }
});

// ─── POST /api/bookings/:id/terminate ─────────────────────────────────────────
router.post("/bookings/:id/terminate", requireAnyRole("owner", "admin"), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2147483647) {
    res.status(400).json({ error: "ID tidak valid" });
    return;
  }

  const { reason } = req.body as { reason?: string };

  try {
    const condition = and(eq(tenantBookingsTable.id, id), siteScope(tenantBookingsTable.siteId, req.siteId));
    const [before] = await db
      .select(bookingSelect)
      .from(tenantBookingsTable)
      .leftJoin(tenantsTable, and(eq(tenantBookingsTable.tenantId, tenantsTable.id), eq(tenantBookingsTable.siteId, tenantsTable.siteId)))
      .where(condition);

    if (!before) {
      res.status(404).json({ error: "Kontrak tidak ditemukan" });
      return;
    }

    if (!isConcreteSite(before.siteId)) {
      res.status(409).json({ error: "Lokasi kontrak perlu direkonsiliasi" });
      return;
    }
    const [tenant] = await db.select({ id: tenantsTable.id }).from(tenantsTable)
      .where(and(eq(tenantsTable.id, before.tenantId), eq(tenantsTable.siteId, before.siteId))).limit(1);
    if (!tenant) {
      res.status(409).json({ error: "Lokasi kontrak dan tenant perlu direkonsiliasi" });
      return;
    }

    const [updated] = await db
      .update(tenantBookingsTable)
      .set({
        contractStatus: "terminated",
        bookingStatus: "batal",
        adminNotes: reason ? `[TERMINATE] ${reason}` : "[TERMINATE]",
        updatedAt: new Date(),
      })
      .where(and(condition, eq(tenantBookingsTable.siteId, before.siteId)))
      .returning();
    if (!updated) { res.status(404).json({ error: "Kontrak tidak ditemukan" }); return; }

    logAudit(req, {
      action: "terminate_booking",
      entityType: "booking",
      entityId: id,
      beforeData: before,
      afterData: { ...before, contractStatus: "terminated", reason },
    });

    res.json({ success: true, booking: withPrivateContractDocument(updated) });

    // Notifikasi WA terminasi — fire-and-forget
    if (before) {
      const [tenant] = await db
        .select({ phone: tenantsTable.phone, ownerName: tenantsTable.ownerName })
        .from(tenantsTable)
        .where(and(eq(tenantsTable.id, before.tenantId!), siteScope(tenantsTable.siteId, before.siteId ?? -1)));
      const phone = tenant?.phone;
      if (phone) {
        const sentBy = (req.user as { email?: string } | undefined)?.email ?? null;
        const terminateCompanyName = await getSiteCompanyName(before.siteId ?? null);
        sendContractTerminated({
          ownerName: tenant.ownerName ?? before.tenantName ?? "Tenant",
          businessName: before.tenantName ?? "-",
          contractNumber: before.contractNumber,
          orderNumber: before.orderNumber ?? "",
          unitCode: before.unitCode ?? "-",
          reason: reason ?? null,
          phone,
          companyName: terminateCompanyName,
        }).then(async (result) => {
          try {
            await db.insert(waLogsTable).values({
              siteId: before.siteId ?? null,
              tenantId: before.tenantId ?? null,
              invoiceId: null,
              phone,
              messageType: "contract_terminated",
              status: result.skipped ? "skipped" : result.ok ? "sent" : "failed",
              errorMessage: result.error ?? null,
              sentBy,
            });
          } catch { /* abaikan error logging */ }
        }).catch(() => {});
      }
    }

    // Auto-blast notif ke calon tenant antrean yang berminat pada unit ini (fire-and-forget)
    const freedUnitCode = before.unitCode;
    if (freedUnitCode) {
      void (async () => {
        try {
          const siteId = before.siteId ?? 0;
          const calonResult = await db.execute(
            sql`SELECT id, pic_name, brand_name, phone, interested_unit
                FROM tenant_draft_agreements
                WHERE status IN ('pending', 'approved')
                  AND booking_id IS NULL
                  AND phone IS NOT NULL
                  AND TRIM(phone) <> ''
                  AND (${siteId} = 0 OR site_id = ${siteId} OR site_id = 0)
                  AND (
                    interested_unit IS NULL
                    OR TRIM(interested_unit) = ''
                    OR LOWER(interested_unit) = LOWER(${freedUnitCode})
                  )
                ORDER BY created_at ASC`
          );
          const calonList = (calonResult as { rows: Record<string, unknown>[] }).rows;
          if (calonList.length === 0) return;

          const blastCompanyName = await getSiteCompanyName(siteId).catch(() => undefined);
          for (const calon of calonList) {
            const phone = calon["phone"] as string;
            const picName = (calon["brand_name"] as string | null) ?? (calon["pic_name"] as string | null) ?? undefined;
            await new Promise((r) => setTimeout(r, 400));
            await sendCalonTenantUnitAvailable(phone, picName, [freedUnitCode], blastCompanyName).catch(() => {});
          }
        } catch { /* abaikan error blast */ }
      })();
    }
  } catch (err) {
    req.log.error(err, "Failed to terminate booking");
    res.status(500).json({ error: "Gagal mengakhiri kontrak" });
  }
});

// ─── DELETE /api/bookings/:id ─────────────────────────────────────────────────
router.delete("/bookings/:id", requireAnyRole("owner", "admin"), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2147483647) { res.status(400).json({ error: "ID tidak valid" }); return; }

  try {
    const deleteCondition = and(eq(tenantBookingsTable.id, id), siteScope(tenantBookingsTable.siteId, req.siteId));
    const [existing] = await db
      .select(bookingSelect)
      .from(tenantBookingsTable)
      .leftJoin(tenantsTable, and(eq(tenantBookingsTable.tenantId, tenantsTable.id), eq(tenantBookingsTable.siteId, tenantsTable.siteId)))
      .where(deleteCondition);

    if (!existing) { res.status(404).json({ error: "Kontrak tidak ditemukan" }); return; }

    const isActive = existing.contractStatus === "active" || existing.contractStatus === "expiring_soon";
    if (isActive) {
      res.status(409).json({ error: "Kontrak yang masih aktif tidak dapat dihapus. Gunakan fitur Terminasi terlebih dahulu." });
      return;
    }

    const relatedInvoices = await db
      .select({ id: tenantInvoicesTable.id, status: tenantInvoicesTable.status })
      .from(tenantInvoicesTable)
      .where(and(
        eq(tenantInvoicesTable.bookingId, id),
        eq(tenantInvoicesTable.status, "paid"),
      ));

    if (relatedInvoices.length > 0) {
      res.status(409).json({ error: "Kontrak yang sudah memiliki invoice lunas tidak dapat dihapus" });
      return;
    }

    const deleted = await db.delete(tenantBookingsTable).where(deleteCondition).returning({ id: tenantBookingsTable.id });
    if (deleted.length !== 1) { res.status(404).json({ error: "Kontrak tidak ditemukan" }); return; }

    logAudit(req, {
      action: "delete_booking",
      entityType: "booking",
      entityId: id,
      beforeData: existing,
    });

    res.json({ success: true, message: "Kontrak berhasil dihapus" });
  } catch (err) {
    req.log.error(err, "Failed to delete booking");
    res.status(500).json({ error: "Gagal menghapus kontrak" });
  }
});

export default router;
