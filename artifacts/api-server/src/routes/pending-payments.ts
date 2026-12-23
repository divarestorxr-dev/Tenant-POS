import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import {
  tenantPaymentsTable,
  tenantInvoicesTable,
  tenantsTable,
  tenantReceiptsTable,
  mallSitesTable,
} from "@workspace/db/schema";
import { eq, and, inArray, desc, sql, isNull } from "drizzle-orm";
import { z } from "zod";
import { requireAnyRole } from "../middlewares/auth";
import { sseBroker } from "../lib/sse-broker";
import { sendPaymentApproved, sendPaymentRejected, notifyAdminGroup } from "../lib/whatsapp";
import { logAudit } from "../lib/audit";
import { writePaymentEvent, normalizePaymentMethod } from "../lib/payment-events";
import { approveExistingPayment, LedgerError } from "../lib/payment-ledger";
import { postTenantPaymentAccountingEntry } from "../lib/accounting-entry";
import { logger } from "../lib/logger";
import { privateReceiptEligible, renderPrivateReceiptPdf } from "../lib/private-receipt-delivery";
import { getTenantPosMessageStatus, isTenantPosWaOnline, normalizeWhatsappDestination, sendGatewayPrivateReceiptPdf } from "../lib/whatsapp-gateway-client";
import { assertPrivateReceiptStorageReady, stagePrivateReceiptPdf } from "../lib/supabase-storage";
import { isLikelyYearAmount } from "../lib/ocr-service";
import {
  downloadFromStorage,
  getPaymentProofBucket,
  getStorageObjectPath,
} from "../lib/supabase-storage";

const router: IRouter = Router();

router.use(
  "/pending-payments",
  requireAnyRole("owner", "admin", "finance"),
);

const pendingPaymentSelect = {
  id: tenantPaymentsTable.id,
  receiptNumber: tenantPaymentsTable.receiptNumber,
  amount: tenantPaymentsTable.amount,
  paymentMethod: tenantPaymentsTable.paymentMethod,
  proofUrl: tenantPaymentsTable.proofUrl,
  proofImageUrl: tenantPaymentsTable.proofImageUrl,
  referenceNumber: tenantPaymentsTable.referenceNumber,
  notes: tenantPaymentsTable.notes,
  createdAt: tenantPaymentsTable.createdAt,
  approvalStatus: tenantPaymentsTable.approvalStatus,
  rejectionReason: tenantPaymentsTable.rejectionReason,
  approvedBy: tenantPaymentsTable.approvedBy,
  approvedAt: tenantPaymentsTable.approvedAt,
  invoiceId: tenantPaymentsTable.invoiceId,
  tenantId: tenantPaymentsTable.tenantId,
  invoiceNumber: tenantInvoicesTable.invoiceNumber,
  totalAmount: tenantInvoicesTable.totalAmount,
  outstandingAmount: tenantInvoicesTable.outstandingAmount,
  tenantName: tenantsTable.businessName,
  ownerName: tenantsTable.ownerName,
  phone: tenantsTable.phone,
  ocrExtractedAmount: tenantPaymentsTable.ocrExtractedAmount,
  ocrConfidence: tenantPaymentsTable.ocrConfidence,
  invoiceAllocationAmount: tenantPaymentsTable.invoiceAllocationAmount,
  surchargeAllocationAmount: tenantPaymentsTable.surchargeAllocationAmount,
} as const;

// ─── GET /api/pending-payments ────────────────────────────────────────────────
router.get("/pending-payments", async (req, res) => {
  try {
    const { status } = req.query;

    const statuses = status && status !== "all"
      ? [String(status)]
      : ["pending_review", "approved", "rejected"];

    const rows = await db
      .select(pendingPaymentSelect)
      .from(tenantPaymentsTable)
      .leftJoin(
        tenantInvoicesTable,
        eq(tenantPaymentsTable.invoiceId, tenantInvoicesTable.id),
      )
      .leftJoin(
        tenantsTable,
        eq(tenantPaymentsTable.tenantId, tenantsTable.id),
      )
      .where(
        and(
          inArray(tenantPaymentsTable.approvalStatus, statuses),
          req.siteId > 0 ? eq(tenantPaymentsTable.siteId, req.siteId) : undefined,
        ),
      )
      .orderBy(desc(tenantPaymentsTable.createdAt));

    res.json(rows.map(({ proofImageUrl, ...row }) => ({
      ...row,
      proofUrl: row.proofUrl || proofImageUrl
        ? `/api/pending-payments/${row.id}/proof`
        : null,
    })));
  } catch (err) {
    res.status(500).json({ error: "Gagal mengambil data pembayaran" });
  }
});

router.get("/pending-payments/:id/proof", async (req, res) => {
  const paymentId = Number(req.params.id);
  if (!Number.isInteger(paymentId) || paymentId <= 0) {
    res.status(400).json({ error: "ID pembayaran tidak valid" });
    return;
  }

  const [payment] = await db
    .select({
      proofUrl: tenantPaymentsTable.proofUrl,
      proofImageUrl: tenantPaymentsTable.proofImageUrl,
    })
    .from(tenantPaymentsTable)
    .where(and(
      eq(tenantPaymentsTable.id, paymentId),
      req.siteId > 0 ? eq(tenantPaymentsTable.siteId, req.siteId) : undefined,
    ))
    .limit(1);

  const storedUrl = payment?.proofUrl || payment?.proofImageUrl;
  if (!storedUrl) {
    res.status(404).json({ error: "Bukti pembayaran tidak tersedia" });
    return;
  }

  const proofBuckets = [...new Set([getPaymentProofBucket(), "expense-receipts"] )];
  const matchedProof = proofBuckets
    .map((candidate) => ({ bucket: candidate, filePath: getStorageObjectPath(storedUrl, candidate) }))
    .find((candidate) => candidate.filePath !== null);
  const bucket = matchedProof?.bucket ?? getPaymentProofBucket();
  const filePath = matchedProof?.filePath ?? null;
  if (!filePath) {
    res.status(422).json({
      error: `Lokasi bukti pembayaran tidak cocok dengan bucket "${bucket}"`,
      code: "STORAGE_OBJECT_INVALID",
    });
    return;
  }

  try {
    const file = await downloadFromStorage(bucket, filePath);
    const safeFilename = (filePath.split("/").pop() ?? "bukti-bayar")
      .replace(/[^a-zA-Z0-9._-]/g, "_");
    res.setHeader("Content-Type", file.contentType);
    res.setHeader("Content-Disposition", `inline; filename="${safeFilename}"`);
    res.setHeader("Cache-Control", "private, max-age=300");
    res.send(file.buffer);
  } catch (err) {
    logger.error({ err, paymentId, filePath }, "[pending-payments] gagal mengambil bukti pembayaran");
    res.status(502).json({
      error: `Bukti pembayaran gagal dimuat dari Supabase Storage bucket "${bucket}". Periksa bucket dan permission server.`,
      code: "STORAGE_DOWNLOAD_FAILED",
    });
  }
});

// ─── GET /api/pending-payments/count ─────────────────────────────────────────
router.get("/pending-payments/count", async (req, res) => {
  try {
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(tenantPaymentsTable)
      .where(and(
        eq(tenantPaymentsTable.approvalStatus, "pending_review"),
        req.siteId > 0 ? eq(tenantPaymentsTable.siteId, req.siteId) : undefined,
      ));

    res.json({ count: row?.count ?? 0 });
  } catch {
    res.json({ count: 0 });
  }
});

// Satu aggregate request untuk badge tab. Menggantikan tiga full-list request
// dari frontend yang sebelumnya saling berebut koneksi DB saat halaman dibuka.
router.get("/pending-payments/counts", async (req, res) => {
  try {
    const rows = await db
      .select({
        status: tenantPaymentsTable.approvalStatus,
        count: sql<number>`count(*)::int`,
      })
      .from(tenantPaymentsTable)
      .where(and(
        inArray(tenantPaymentsTable.approvalStatus, ["pending_review", "approved", "rejected"]),
        req.siteId > 0 ? eq(tenantPaymentsTable.siteId, req.siteId) : undefined,
      ))
      .groupBy(tenantPaymentsTable.approvalStatus);

    const counts = { pending_review: 0, approved: 0, rejected: 0 };
    for (const row of rows) {
      if (row.status === "pending_review" || row.status === "approved" || row.status === "rejected") {
        counts[row.status] = row.count;
      }
    }
    res.json(counts);
  } catch {
    res.json({ pending_review: 0, approved: 0, rejected: 0 });
  }
});

// ─── POST /api/pending-payments/:id/approve ───────────────────────────────────
const approveSchema = z.object({ allocateExcessToSurcharge: z.boolean().optional().default(false) });

router.post("/pending-payments/:id/approve", async (req, res) => {
  const id = Number(req.params.id);
  if (isNaN(id)) { res.status(400).json({ error: "ID tidak valid" }); return; }

  const approvalInput = approveSchema.safeParse(req.body ?? {});
  if (!approvalInput.success) { res.status(400).json({ error: "Data alokasi tidak valid" }); return; }

  try {
    const result = await db.transaction(async (tx) => {
      const [payment] = await tx
        .select()
        .from(tenantPaymentsTable)
        .where(and(
          eq(tenantPaymentsTable.id, id),
          req.siteId > 0 ? eq(tenantPaymentsTable.siteId, req.siteId) : undefined,
        ))
        .for("update");

      if (!payment) throw Object.assign(new Error("Pembayaran tidak ditemukan"), { status: 404 });
      if (payment.approvalStatus !== "pending_review") {
        throw Object.assign(
          new Error("Pembayaran ini sudah diproses sebelumnya"),
          { status: 409 },
        );
      }

      if (!payment.invoiceId) {
        throw Object.assign(new Error("Pembayaran tidak terhubung ke invoice"), { status: 400 });
      }

      const [invoice] = await tx
        .select()
        .from(tenantInvoicesTable)
        .where(and(
          eq(tenantInvoicesTable.id, payment.invoiceId),
          payment.siteId == null ? isNull(tenantInvoicesTable.siteId) : eq(tenantInvoicesTable.siteId, payment.siteId),
        ))
        .for("update");

      if (!invoice) throw Object.assign(new Error("Invoice tidak ditemukan"), { status: 404 });
      if (invoice.status === "cancelled") {
        throw Object.assign(new Error("Invoice telah dibatalkan"), { status: 409 });
      }

      if (
        isLikelyYearAmount(Number(payment.amount)) &&
        Number(invoice.outstandingAmount ?? invoice.totalAmount ?? 0) >= 100_000
      ) {
        throw Object.assign(
          new Error(
            `Nominal Rp ${Number(payment.amount).toLocaleString("id-ID")} terlihat seperti angka tahun hasil OCR. ` +
            "Pembayaran tidak dapat disetujui sebelum nominal diperbaiki."
          ),
          { status: 422, code: "OCR_AMOUNT_SUSPICIOUS" },
        );
      }

      const approvedBy = req.user?.name ?? req.user?.email ?? "Admin";
      const now = new Date();

      const grossAmount = Number(payment.amount);
      const outstanding = Number(invoice.outstandingAmount ?? invoice.totalAmount ?? 0);
      const [site] = invoice.siteId
        ? await tx
            .select({ type: mallSitesTable.type })
            .from(mallSitesTable)
            .where(eq(mallSitesTable.id, invoice.siteId))
            .limit(1)
        : [null];
      const isSportCenter = site?.type === "sport_center";

      if (approvalInput.data.allocateExcessToSurcharge && !isSportCenter) {
        throw Object.assign(
          new Error("Alokasi surcharge hanya tersedia untuk tenant Sport Center"),
          { status: 400 },
        );
      }

      const allocateExcess =
        isSportCenter && approvalInput.data.allocateExcessToSurcharge && grossAmount > outstanding;
      const invoiceAmount = allocateExcess ? Math.max(outstanding, 0) : grossAmount;
      const surchargeAmount = allocateExcess ? Math.max(grossAmount - invoiceAmount, 0) : 0;

      const ledger = await approveExistingPayment(
        tx,
        payment.id,
        invoice.id,
        approvedBy,
        now,
        { invoiceAmount, surchargeAmount },
      );

      const [updatedPayment] = await tx
        .select()
        .from(tenantPaymentsTable)
        .where(and(
          eq(tenantPaymentsTable.id, id),
          req.siteId > 0 ? eq(tenantPaymentsTable.siteId, req.siteId) : undefined,
        ));

      const [updatedInvoice] = await tx
        .select()
        .from(tenantInvoicesTable)
        .where(and(
          eq(tenantInvoicesTable.id, invoice.id),
          invoice.siteId == null ? isNull(tenantInvoicesTable.siteId) : eq(tenantInvoicesTable.siteId, invoice.siteId),
        ));

      return { payment: updatedPayment!, invoice: updatedInvoice!, ledger };
    });

    logAudit(req, {
      action: "approve_payment",
      entityType: "payment",
      entityId: id,
      afterData: { paymentId: id, approvedBy: req.user?.name, invoiceStatus: result.invoice.status, invoiceAllocationAmount: result.ledger.invoiceAmount, surchargeAllocationAmount: result.ledger.surchargeAmount },
    });

    sseBroker.publish("payment_approved", {
      paymentId: id,
      invoiceId: result.invoice.id,
    });

    // Generate receipt entry for the approved OCR/manual payment (fire-and-forget)
    void (async () => {
      try {
        const p = result.payment;
        const inv = result.invoice;
        const tenantRow = p.tenantId
          ? await db
              .select({ ownerName: tenantsTable.ownerName, businessName: tenantsTable.businessName })
              .from(tenantsTable)
              .where(eq(tenantsTable.id, p.tenantId))
              .then((r) => r[0])
          : null;

        await db.insert(tenantReceiptsTable).values({
          paymentId: p.id,
          invoiceId: inv.id,
          tenantId: p.tenantId ?? 0,
          siteId: p.siteId ?? null,
          receiptNumber: p.receiptNumber ?? `RCT-${p.id}`,
          fileUrl: "",
          invoiceNumber: inv.invoiceNumber,
          businessName: tenantRow?.businessName ?? null,
          ownerName: tenantRow?.ownerName ?? null,
          amountPaid: String(p.amount),
          taxAmount: "0",
          netAmount: String(p.amount),
          paymentMethod: p.paymentMethod ?? null,
          kasirName: req.user?.name ?? "Admin",
          waStatus: "skipped",
        }).onConflictDoNothing();

        // Tenant invoice accounting only. Do not also create a POS-domain journal.
        await postTenantPaymentAccountingEntry({
          paymentId: p.id,
          siteId: p.siteId ?? null,
          invoiceNumber: inv.invoiceNumber ?? null,
          businessName: tenantRow?.businessName ?? null,
          amountPaid: result.ledger.invoiceAmount,
          surchargeAmount: result.ledger.surchargeAmount,
          paymentMethod: p.paymentMethod ?? "transfer",
          transactionDate: p.paidAt ?? new Date(),
          receiptNumber: p.receiptNumber ?? `RCT-${p.id}`,
          sourceModule: "payment_proof_approval",
        });
      } catch (err) {
        logger.error({ err: err }, "[approve_payment] post-commit side-effects gagal:");
      }
    })();

    writePaymentEvent({
      sourceApp: "tenant_management",
      ownerApp: "tenant_management",
      sourceModule: "tenant_invoice",
      sourceTable: "tenant_payments",
      sourceId: result.payment.id,
      tenantId: result.payment.tenantId ?? null,
      siteId: result.payment.siteId ?? null,
      invoiceId: result.payment.invoiceId ?? null,
      amount: parseFloat(String(result.payment.amount)),
      direction: "IN",
      paymentMethod: normalizePaymentMethod(result.payment.paymentMethod ?? "transfer"),
      paymentReference: result.payment.referenceNumber ?? null,
      proofUrl: result.payment.proofUrl ?? result.payment.proofImageUrl ?? null,
      paymentStatus: "confirmed",
      metadata: {
        receiptNumber: result.payment.receiptNumber,
        approvedBy: req.user?.name ?? req.user?.email ?? "Admin",
        invoiceStatus: result.invoice.status,
        grossAmount: parseFloat(String(result.payment.amount)),
        invoiceAllocationAmount: result.ledger.invoiceAmount,
        surchargeAllocationAmount: result.ledger.surchargeAmount,
      },
    }).catch(() => {});

    if (result.invoice.tenantId) {
      const [tenant] = await db
        .select({ ownerName: tenantsTable.ownerName, businessName: tenantsTable.businessName, phone: tenantsTable.phone })
        .from(tenantsTable)
        .where(eq(tenantsTable.id, result.invoice.tenantId));

      if (tenant?.phone) {
        await sendPaymentApproved({
          ownerName: tenant.ownerName,
          businessName: tenant.businessName,
          invoiceNumber: result.invoice.invoiceNumber,
          amount: result.payment.amount,
          phone: tenant.phone,
        }).catch(() => {});
      }

      // Notifikasi ke WA Group admin
      notifyAdminGroup({
        eventType: "payment_approved",
        businessName: tenant?.businessName ?? "Tenant",
        ownerName: tenant?.ownerName ?? "-",
        invoiceNumber: result.invoice.invoiceNumber,
        receiptNumber: result.payment.receiptNumber,
        amount: result.payment.amount,
        paymentMethod: result.payment.paymentMethod ?? undefined,
      }).catch(() => {});
    }

    res.json({ success: true, payment: result.payment, invoice: result.invoice, allocation: { invoiceAmount: result.ledger.invoiceAmount, surchargeAmount: result.ledger.surchargeAmount } });
  } catch (err) {
    if (err instanceof LedgerError) {
      const httpCode = err.code === "OVERPAYMENT" ? 400 : 409;
      res.status(httpCode).json({ error: err.message, code: err.code });
      return;
    }
    const e = err as Error & { status?: number };
    if (e.status) {
      res.status(e.status).json({ error: e.message });
    } else {
      res.status(500).json({ error: "Gagal menyetujui pembayaran" });
    }
  }
});

// Explicit one-time recovery; this never reruns approval, writes a payment or
// calls the reminder or group notification paths.
const privateReceiptRequest = z.object({
  expectedReceiptNumber: z.string().regex(/^[A-Z0-9-]{1,80}$/),
  expectedRecipient: z.string().regex(/^62[0-9]{8,15}$/),
});

router.post("/pending-payments/:id/private-receipt", requireAnyRole("owner"), async (req, res) => {
  const id = Number(req.params.id);
  const input = privateReceiptRequest.safeParse(req.body);
  const siteId = req.siteId;
  if (!Number.isSafeInteger(id) || id <= 0 || !input.success || !Number.isSafeInteger(siteId) || siteId <= 0) {
    res.status(400).json({ error: "PRIVATE_RECEIPT_SCOPE_REQUIRED" }); return;
  }
  if (process.env.TENANT_PRIVATE_RECEIPT_ENABLED !== "true") {
    res.status(503).json({ error: "PRIVATE_RECEIPT_DISABLED" }); return;
  }
  try {
    const data = await db.transaction(async (tx) => {
      const [payment] = await tx.select().from(tenantPaymentsTable)
        .where(and(eq(tenantPaymentsTable.id,id),eq(tenantPaymentsTable.siteId,siteId))).for("update");
      if (!payment || !payment.tenantId || !payment.invoiceId) throw Object.assign(new Error("PRIVATE_RECEIPT_NOT_FOUND"),{status:404});
      const [invoice] = await tx.select().from(tenantInvoicesTable)
        .where(and(eq(tenantInvoicesTable.id,payment.invoiceId),eq(tenantInvoicesTable.siteId,siteId),eq(tenantInvoicesTable.tenantId,payment.tenantId))).for("update");
      const [tenant] = await tx.select().from(tenantsTable)
        .where(and(eq(tenantsTable.id,payment.tenantId),eq(tenantsTable.siteId,siteId))).for("update");
      const [site] = await tx.select().from(mallSitesTable).where(eq(mallSitesTable.id,siteId));
      const receipts = await tx.select().from(tenantReceiptsTable)
        .where(and(eq(tenantReceiptsTable.paymentId,id),eq(tenantReceiptsTable.siteId,siteId))).for("update");
      const receipt = receipts[0];
      if (receipts.length !== 1 || !receipt || !invoice || !tenant || !site || !tenant.phone ||
          !payment.paidAt || invoice.outstandingAmount == null || payment.refundAmount == null || receipt.invoiceId !== invoice.id || receipt.tenantId !== tenant.id ||
          receipt.receiptNumber !== input.data.expectedReceiptNumber ||
          receipt.invoiceNumber !== invoice.invoiceNumber ||
          normalizeWhatsappDestination(tenant.phone) !== input.data.expectedRecipient ||
          Number(receipt.amountPaid) !== Number(payment.amount) ||
          payment.companyId == null || payment.companyId !== invoice.companyId ||
          payment.companyId !== tenant.companyId || payment.companyId !== site.companyId) {
        throw Object.assign(new Error("PRIVATE_RECEIPT_IDENTITY_MISMATCH"),{status:409});
      }
      if (receipt.waStatus === "sent") return {kind:"already_sent" as const,receipt};
      if (receipt.waStatus === "pending" && receipt.waError?.startsWith("PRIVATE_RECEIPT_GATEWAY:")) {
        return {kind:"reconcile" as const,receipt,messageId:receipt.waError.slice("PRIVATE_RECEIPT_GATEWAY:".length)};
      }
      if (!privateReceiptEligible({
        approvalStatus: payment.approvalStatus, paymentStatus: payment.paymentStatus,
        isVoided: payment.isVoided, invoiceStatus: invoice.status,
        outstandingAmount: Number(invoice.outstandingAmount), amount: Number(payment.amount),
        refundAmount: Number(payment.refundAmount), duplicateOfPaymentId: payment.duplicateOfPaymentId,
        waStatus: receipt.waStatus, waError: receipt.waError, fileUrl: receipt.fileUrl,
      })) throw Object.assign(new Error("PRIVATE_RECEIPT_NOT_ELIGIBLE_OR_RECONCILE_REQUIRED"),{status:409});
      // No automatic retry after claim. Crash/unknown result needs explicit
      // Gateway readback using the stable payment/receipt idempotency identity.
      if (!await isTenantPosWaOnline()) throw Object.assign(new Error("PRIVATE_RECEIPT_GATEWAY_OFFLINE"),{status:503});
      try {
        await assertPrivateReceiptStorageReady(`receipts/${siteId}/${receipt.receiptNumber}.pdf`);
      } catch {
        throw Object.assign(new Error("PRIVATE_RECEIPT_STORAGE_NOT_READY"),{status:503});
      }
      const [claimed] = await tx.update(tenantReceiptsTable)
        .set({waStatus:"pending",waError:"PRIVATE_RECEIPT_CLAIMED"})
        .where(and(eq(tenantReceiptsTable.id,receipt.id),eq(tenantReceiptsTable.waStatus,"skipped"),isNull(tenantReceiptsTable.waError)))
        .returning({id:tenantReceiptsTable.id});
      if (!claimed) throw Object.assign(new Error("PRIVATE_RECEIPT_CLAIM_CONFLICT"),{status:409});
      return {kind:"claimed" as const,receipt,payment,invoice,tenant,site};
    });
    if (data.kind === "already_sent") { res.json({status:"already_sent",receiptNumber:data.receipt.receiptNumber}); return; }
    if (data.kind === "reconcile") {
      const delivery = await getTenantPosMessageStatus(data.messageId);
      if (delivery === "delivered" || delivery === "read") {
        await db.update(tenantReceiptsTable).set({waStatus:"sent"})
          .where(and(eq(tenantReceiptsTable.id,data.receipt.id),eq(tenantReceiptsTable.waStatus,"pending"),
            eq(tenantReceiptsTable.waError,"PRIVATE_RECEIPT_GATEWAY:" + data.messageId)));
      }
      res.json({status:delivery,messageId:data.messageId,receiptNumber:data.receipt.receiptNumber}); return;
    }
    const {receipt,payment,invoice,tenant,site} = data;
    const pdf = await renderPrivateReceiptPdf({
      receiptNumber: receipt.receiptNumber, invoiceNumber: invoice.invoiceNumber,
      businessName: receipt.businessName ?? tenant.businessName, ownerName: receipt.ownerName ?? tenant.ownerName,
      companyName: site.companyName, siteName: site.name, amount:Number(receipt.amountPaid),
      paidAt:payment.paidAt!, paymentMethod:receipt.paymentMethod ?? payment.paymentMethod,
    });
    const url = await stagePrivateReceiptPdf(`receipts/${siteId}/${receipt.receiptNumber}.pdf`,pdf);
    // Recheck immediately before enqueue; any change fails closed and the
    // existing claim remains pending so another execution cannot duplicate it.
    const [current] = await db.select({status:tenantPaymentsTable.paymentStatus,approval:tenantPaymentsTable.approvalStatus,
      voided:tenantPaymentsTable.isVoided,refund:tenantPaymentsTable.refundAmount}).from(tenantPaymentsTable)
      .where(and(eq(tenantPaymentsTable.id,id),eq(tenantPaymentsTable.siteId,siteId)));
    const [currentInvoice] = await db.select({status:tenantInvoicesTable.status,outstandingAmount:tenantInvoicesTable.outstandingAmount})
      .from(tenantInvoicesTable).where(and(eq(tenantInvoicesTable.id,invoice.id),eq(tenantInvoicesTable.siteId,siteId)));
    const [currentTenant] = await db.select({phone:tenantsTable.phone}).from(tenantsTable)
      .where(and(eq(tenantsTable.id,tenant.id),eq(tenantsTable.siteId,siteId)));
    if (!current || current.voided || current.approval !== "approved" || current.status.toLowerCase() !== "paid" ||
        current.refund == null || Number(current.refund) !== 0 || !currentInvoice || currentInvoice.status !== "paid" ||
        currentInvoice.outstandingAmount == null || Number(currentInvoice.outstandingAmount) !== 0 || !currentTenant?.phone ||
        normalizeWhatsappDestination(currentTenant.phone) !== input.data.expectedRecipient) {
      res.status(409).json({error:"PRIVATE_RECEIPT_CHANGED_RECONCILE_REQUIRED"}); return;
    }
    const result = await sendGatewayPrivateReceiptPdf(currentTenant.phone,url,receipt.receiptNumber,payment.id);
    if (!result.ok || result.skipped || !result.messageId) {
      res.status(503).json({error:"PRIVATE_RECEIPT_SEND_RECONCILE_REQUIRED"}); return;
    }
    await db.update(tenantReceiptsTable).set({waError:"PRIVATE_RECEIPT_GATEWAY:" + result.messageId})
      .where(and(eq(tenantReceiptsTable.id,receipt.id),eq(tenantReceiptsTable.waStatus,"pending"),
        eq(tenantReceiptsTable.waError,"PRIVATE_RECEIPT_CLAIMED")));
    logAudit(req,{action:"private_receipt_enqueued",entityType:"payment",entityId:id,
      afterData:{receiptNumber:receipt.receiptNumber,messageId:result.messageId}});
    res.status(202).json({status:"queued",messageId:result.messageId,receiptNumber:receipt.receiptNumber});
  } catch (error) {
    const err = error as Error & {status?:number};
    logger.warn({paymentId:id,code:err.status ?? 500},"private receipt recovery stopped; reconcile before retry");
    res.status(err.status ?? 500).json({error:err.status ? err.message : "PRIVATE_RECEIPT_RECONCILE_REQUIRED"});
  }
});

// ─── POST /api/pending-payments/:id/reject ────────────────────────────────────
const rejectSchema = z.object({
  reason: z.string().min(1, "Alasan penolakan wajib diisi"),
});

router.post("/pending-payments/:id/reject", async (req, res) => {
  const id = Number(req.params.id);
  if (isNaN(id)) { res.status(400).json({ error: "ID tidak valid" }); return; }

  const parsed = rejectSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Data tidak valid" });
    return;
  }

  try {
    const rejection = await db.transaction(async (tx) => {
      const [payment] = await tx
        .select()
        .from(tenantPaymentsTable)
        .where(and(
          eq(tenantPaymentsTable.id, id),
          req.siteId > 0 ? eq(tenantPaymentsTable.siteId, req.siteId) : undefined,
        ))
        .for("update");

      if (!payment) return { status: "not_found" as const };
      if (payment.approvalStatus !== "pending_review") return { status: "already_processed" as const };

      const [updated] = await tx
        .update(tenantPaymentsTable)
        .set({
          approvalStatus: "rejected",
          rejectionReason: parsed.data.reason,
          updatedAt: new Date(),
        })
        .where(and(
          eq(tenantPaymentsTable.id, id),
          payment.siteId == null ? isNull(tenantPaymentsTable.siteId) : eq(tenantPaymentsTable.siteId, payment.siteId),
          eq(tenantPaymentsTable.approvalStatus, "pending_review"),
          req.siteId > 0 ? eq(tenantPaymentsTable.siteId, req.siteId) : undefined,
        ))
        .returning();

      if (!updated) return { status: "already_processed" as const };
      return { status: "ok" as const, payment, updated };
    });

    if (rejection.status === "not_found") {
      res.status(404).json({ error: "Pembayaran tidak ditemukan" });
      return;
    }
    if (rejection.status === "already_processed") {
      res.status(409).json({ error: "Pembayaran sudah diproses atau tidak lagi berada pada site aktif" });
      return;
    }
    const { payment, updated } = rejection;

    logAudit(req, {
      action: "reject_payment",
      entityType: "payment",
      entityId: id,
      afterData: { paymentId: id, reason: parsed.data.reason },
    });

    sseBroker.publish("payment_rejected", { paymentId: id });

    if (payment.tenantId) {
      const [invoiceData] = payment.invoiceId
        ? await db
            .select({ invoiceNumber: tenantInvoicesTable.invoiceNumber })
            .from(tenantInvoicesTable)
            .where(and(
              eq(tenantInvoicesTable.id, payment.invoiceId),
              payment.siteId == null ? isNull(tenantInvoicesTable.siteId) : eq(tenantInvoicesTable.siteId, payment.siteId),
            ))
        : [null];

      const [tenant] = await db
        .select({ ownerName: tenantsTable.ownerName, businessName: tenantsTable.businessName, phone: tenantsTable.phone })
        .from(tenantsTable)
        .where(eq(tenantsTable.id, payment.tenantId));

      if (tenant?.phone && invoiceData?.invoiceNumber) {
        await sendPaymentRejected({
          ownerName: tenant.ownerName,
          businessName: tenant.businessName,
          invoiceNumber: invoiceData.invoiceNumber,
          rejectionReason: parsed.data.reason,
          phone: tenant.phone,
        }).catch(() => {});
      }

      notifyAdminGroup({
        eventType: "payment_rejected",
        businessName: tenant?.businessName ?? "Tenant",
        ownerName: tenant?.ownerName ?? "-",
        invoiceNumber: invoiceData?.invoiceNumber ?? null,
        receiptNumber: payment.receiptNumber,
        amount: payment.amount,
        paymentMethod: payment.paymentMethod ?? undefined,
        rejectionReason: parsed.data.reason,
      }).catch(() => {});
    }

    res.json({ success: true, payment: updated });
  } catch (err) {
    res.status(500).json({ error: "Gagal menolak pembayaran" });
  }
});

export default router;
