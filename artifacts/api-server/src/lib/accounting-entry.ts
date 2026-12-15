import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { logger } from "./logger";

interface AccountingEntryParams {
  paymentId: number;
  siteId: number | null;
  invoiceNumber?: string | null;
  businessName?: string | null;
  amountPaid: number;
  surchargeAmount?: number;
  paymentMethod: string;
  transactionDate: Date;
  receiptNumber?: string | null;
  sourceModule?: string;
}

const PPN_RATE = 0.11;

/**
 * Posting pembayaran sewa tenant ke accounting_entries + accounting_entry_lines + accounting_payments.
 * Idempotent via correlation_id = "tenant_payment_{paymentId}" ATAU via unique index (source, source_id).
 * Pilih journal: tunai/qris → CSH, transfer/edc → BNK.
 * Company di-lookup dari tenant pemilik invoice, lalu payment/site sebagai fallback.
 */
export async function postTenantPaymentAccountingEntry(
  params: AccountingEntryParams
): Promise<void> {
  const {
    paymentId,
    siteId,
    invoiceNumber,
    businessName,
    amountPaid,
    surchargeAmount = 0,
    paymentMethod,
    transactionDate,
    receiptNumber,
    sourceModule = "direct_invoice_payment",
  } = params;

  const correlationId = `tenant_payment_${paymentId}`;

  try {
    // --- Idempotency check ---
    // Cek via correlation_id ATAU via unique index (source, source_id)
    // Ini menangani kasus pos-journal.ts sudah membuat entry dengan correlation_id berbeda
    await db.transaction(async (tx) => {
      const payment = await tx.execute(sql`
        SELECT id FROM tenant_payments WHERE id = ${paymentId}
          AND NOT COALESCE(is_voided, false) AND approval_status = 'approved'
        FOR UPDATE
      `);
      if (!payment.rows.length) return;
      const existing = await tx.execute(sql`
        SELECT id FROM accounting_entries ae
        WHERE correlation_id = ${correlationId}
           OR (source = 'tenant_rent_payment'
               AND source_id IS NOT NULL
               AND source_id = ${paymentId}
               AND COALESCE((to_jsonb(ae)->>'is_reversed')::boolean, FALSE) = FALSE
               AND COALESCE((to_jsonb(ae)->>'is_voided')::boolean, FALSE) = FALSE)
        LIMIT 1
      `);
      if ((existing as any).rows?.length > 0) {
        logger.info(`[accounting_entry] Entry sudah ada untuk payment_id=${paymentId} — dilewati`);
        return;
      }

      // --- Lookup company from the payment/invoice first ---
      // One site can contain invoices owned by different companies. Resolving only
      // from mall_sites.company_id can therefore post a valid payment to the wrong
      // company's ledger.
      let companyId: number | null = null;
      let companyCode: string | null = null;
      let usePpn = false;

      const paymentOwnerRow = await tx.execute(sql`
        SELECT
          COALESCE(ti.company_id, t.company_id, tp.company_id) AS company_id,
          c.code AS company_code,
          COALESCE(ti.use_ppn, FALSE) AS use_ppn
        FROM tenant_payments tp
        LEFT JOIN tenant_invoices ti ON ti.id = tp.invoice_id
        LEFT JOIN tenants t ON t.id = ti.tenant_id
        LEFT JOIN companies c ON c.id = COALESCE(ti.company_id, t.company_id, tp.company_id)
        WHERE tp.id = ${paymentId}
        LIMIT 1
      `);
      const paymentOwner = (paymentOwnerRow as any).rows?.[0];

      if (paymentOwner?.company_id) {
        companyId = Number(paymentOwner.company_id);
        companyCode = String(paymentOwner.company_code);
        usePpn = Boolean(paymentOwner.use_ppn);
      } else if (siteId) {
        const siteOwnerRow = await tx.execute(sql`
          SELECT c.id AS company_id, c.code AS company_code
          FROM mall_sites ms
          JOIN companies c ON c.id = ms.company_id
          WHERE ms.id = ${siteId}
          LIMIT 1
        `);
        const row = (siteOwnerRow as any).rows?.[0];
        if (row?.company_id) {
          companyId = Number(row.company_id);
          companyCode = String(row.company_code);
        } else {
          logger.warn(
            `[accounting_entry] mall_sites.id=${siteId} tidak punya company_id yang valid — posting dibatalkan`
          );
        }
      }

      if (!companyId || !companyCode) {
        logger.error(
          `[accounting_entry] Company canonical tidak ditemukan untuk payment_id=${paymentId} — posting dibatalkan`
        );
        return;
      }

      // --- Pembayaran sewa tenant SELALU ke jurnal Bank ---
      // Tenant tidak membayar tunai — semua pembayaran sewa via transfer/bank.
      // Tidak ada routing ke cash journal untuk modul ini.
      const journalRow = await tx.execute(sql`
        SELECT id, code, default_debit_account_id
        FROM accounting_journals
        WHERE company_id = ${companyId} AND type = 'bank'
        ORDER BY id LIMIT 1
      `);
      const journal = (journalRow as any).rows?.[0];
      if (!journal) {
        logger.warn(
          `[accounting_entry] Tidak ada bank journal untuk company_id=${companyId}`
        );
        return;
      }

      const journalId: number = Number(journal.id);
      const journalCode: string = String(journal.code);
      const debitAccountId: number = Number(journal.default_debit_account_id);

      // --- Lookup credit account: 4-1021-{code} (Pendapatan Sewa Tenant) ---
      if (!debitAccountId) throw new Error("Missing journal debit account");
      const coaRow = await tx.execute(sql`
        SELECT id, code FROM chart_of_accounts
        WHERE company_id = ${companyId}
          AND (code LIKE '4-1021-%' OR code LIKE '4-1025-%'
            OR (code = ${"4-1010-" + companyCode} AND name = 'Pendapatan Sewa Tenant'))
        ORDER BY
          CASE WHEN code LIKE '4-1021-%' THEN 0 WHEN code LIKE '4-1025-%' THEN 1 ELSE 2 END,
          id
        LIMIT 1
      `);
      const creditAccountId: number | null =
        (coaRow as any).rows?.[0]?.id != null
          ? Number((coaRow as any).rows[0].id)
          : null;

      const ppnRow = usePpn
        ? await tx.execute(sql`
            SELECT id FROM chart_of_accounts
            WHERE company_id = ${companyId} AND code LIKE '2-1020-%'
            ORDER BY id
            LIMIT 1
          `)
        : null;
      const ppnAccountId: number | null =
        (ppnRow as any)?.rows?.[0]?.id != null
          ? Number((ppnRow as any).rows[0].id)
          : null;
      const rentAmount = Math.max(amountPaid, 0);
      const extraSurcharge = Math.max(surchargeAmount, 0);
      const grossReceived = rentAmount + extraSurcharge;
      const taxAmount =
        usePpn && ppnAccountId
          ? Math.round((rentAmount * PPN_RATE) / (1 + PPN_RATE))
          : 0;
      const netAmount = rentAmount - taxAmount;

      const surchargeCoaRow = extraSurcharge > 0
        ? await tx.execute(sql`
            SELECT id FROM chart_of_accounts
            WHERE company_id = ${companyId} AND code LIKE '4-1020-%'
            ORDER BY id LIMIT 1
          `)
        : null;
      const surchargeAccountId: number | null =
        (surchargeCoaRow as any)?.rows?.[0]?.id != null
          ? Number((surchargeCoaRow as any).rows[0].id)
          : null;

      if (extraSurcharge > 0 && !surchargeAccountId) {
        logger.warn(`[accounting_entry] COA Pendapatan Lain-lain untuk surcharge tidak ditemukan company_id=${companyId}; posting dibatalkan agar jurnal tidak timpang`);
        return;
      }

      if (!creditAccountId) {
        logger.warn(
          `[accounting_entry] COA pendapatan sewa (4-1021-* / 4-1025-* / 4-1010-company) tidak ditemukan untuk company_id=${companyId}, skip`
        );
        return;
      }

      // --- Generate entry_number sequential ---
      const year = transactionDate.getFullYear();
      const journalPrefix = journalCode;
      const likePattern = `${journalPrefix}/${year}/%`;

      await tx.execute(sql`SELECT pg_advisory_xact_lock(${journalId}::int, ${year}::int)`);
      const maxRow = await tx.execute(sql`
        SELECT MAX(entry_number) AS max_num
        FROM accounting_entries
        WHERE journal_id = ${journalId}
          AND entry_number LIKE ${likePattern}
      `);
      const maxNum = (maxRow as any).rows?.[0]?.max_num as string | null;
      let nextSeq = 1;
      if (maxNum) {
        const parts = maxNum.split("/");
        const lastNum = parseInt(parts[parts.length - 1], 10);
        if (!isNaN(lastNum)) nextSeq = lastNum + 1;
      }
      const entryNumber = `${journalPrefix}/${year}/${String(nextSeq).padStart(4, "0")}`;

      // --- Insert accounting_entries ---
      const ref = receiptNumber ?? invoiceNumber ?? `ID-${paymentId}`;
      const description = `Pembayaran Sewa Tenant (${ref})`;
      const dateStr = transactionDate.toISOString().split("T")[0];

      const entryResult = await tx.execute(sql`
        INSERT INTO accounting_entries
          (entry_number, journal_id, date, ref, description, status,
           source, source_module, source_id, total_debit, total_credit,
           company_id, correlation_id, created_at)
        VALUES
          (${entryNumber}, ${journalId}, ${dateStr}::date, ${ref},
           ${description}, 'draft',
           'tenant_rent_payment',
           ${sourceModule}, ${paymentId}, ${grossReceived}, ${grossReceived},
           ${companyId}, ${correlationId}, NOW())
        ON CONFLICT DO NOTHING
        RETURNING id
      `);
      const entryId = Number(entryResult.rows[0]?.id);
      if (!entryId) throw new Error("Journal insert conflict");
      const bizLabel = businessName ?? "Tenant";
      await tx.execute(sql`
        INSERT INTO accounting_entry_lines (entry_id, account_id, description, debit, credit)
        VALUES
          (${entryId}, ${debitAccountId},
           ${extraSurcharge > 0 ? "Penerimaan sewa + surcharge " + ref : "Penerimaan sewa " + ref},
           ${grossReceived}, 0),
          (${entryId}, ${creditAccountId},
           ${"Pendapatan Sewa Tenant — " + bizLabel},
            0, ${netAmount})
      `);
      if (surchargeAccountId && extraSurcharge > 0) {
        await tx.execute(sql`
          INSERT INTO accounting_entry_lines (entry_id, account_id, description, debit, credit)
          VALUES (${entryId}, ${surchargeAccountId}, ${"Cicilan Surcharge Tenant — " + bizLabel}, 0, ${extraSurcharge})
        `);
      }
      if (ppnAccountId && taxAmount > 0) {
        await tx.execute(sql`
          INSERT INTO accounting_entry_lines (entry_id, account_id, description, debit, credit)
          VALUES (${entryId}, ${ppnAccountId}, ${"PPN Keluaran — " + bizLabel}, 0, ${taxAmount})
        `);
      }
      // --- Update status ke 'posted' ---
      await tx.execute(sql`
        UPDATE accounting_entries SET status = 'posted' WHERE id = ${entryId} AND status = 'draft'
      `);

      // --- Insert accounting_payments (idempoten via correlation_id) ---
      const payCorrelationId = `pay-tenant-${paymentId}`;
      const paymentMethodMapped =
        (paymentMethod ?? "").toLowerCase() === "cash" ? "cash"
        : (paymentMethod ?? "").toLowerCase() === "qris" ? "qris"
        : "bank";
      // Older installations have a wider accounting_payments table.
      const columns = await tx.execute(sql`
        SELECT attname FROM pg_attribute WHERE attrelid = 'accounting_payments'::regclass
          AND attnum > 0 AND NOT attisdropped
      `);
      const names = new Set(columns.rows.map(row => row.attname));
      const optional = [
        ["payment_type", sql`'inbound'`],
        ["date", sql`${dateStr}::date`],
        ["journal_id", sql`${journalId}`],
        ["partner_name", sql`${businessName ?? null}`],
      ] as const;
      const extra = optional.filter(([name]) => names.has(name));
      const paymentResult = await tx.execute(sql`
        INSERT INTO accounting_payments
          (entry_id, company_id, source_module, source_table, source_id,
           payment_method, amount, currency, paid_at, ref, description, correlation_id,
           created_at, updated_at${sql.join(extra.map(([name]) => sql`, ${sql.identifier(name)}`), sql``)})
        SELECT ${entryId}, ${companyId}, ${sourceModule}, 'tenant_payments', ${paymentId},
           ${paymentMethodMapped}, ${grossReceived}, 'IDR', ${transactionDate.toISOString()}::timestamptz,
           ${ref}, ${description}, ${payCorrelationId}, NOW(), NOW()
           ${sql.join(extra.map(([, value]) => sql`, ${value}`), sql``)}
        WHERE NOT EXISTS (
          SELECT 1 FROM accounting_payments
          WHERE correlation_id = ${payCorrelationId}
             OR (source_table = 'tenant_payments' AND source_id = ${paymentId})
        ) RETURNING id
      `);
      if (!paymentResult.rows.length) throw new Error("Payment insert conflict");
    });
  } catch (err) {
    logger.error({ err }, "[accounting_entry] Gagal posting ke accounting_entries");
  }
}
