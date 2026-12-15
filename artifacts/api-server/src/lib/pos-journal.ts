import { db } from "@workspace/db";
import { sql } from "drizzle-orm";

const PPN_RATE = 0.11;
const CASH_METHODS = new Set(["tunai", "cash"]);
type JournalTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface PostPosJournalOptions {
  paymentId: number;
  tenantId: number;
  invoiceId?: number | null;
  invoiceNumber?: string | null;
  businessName?: string | null;
  amountPaid: number;
  paymentMethod: string;
  transactionDate: Date;
  kasirName?: string | null;
  siteId?: number | null;
  receiptNumber: string;
  journalPrefix?: string;
  sourceApp?: string;
  sourceModule?: string;
  companyId?: number | null;
}

export interface PostPosJournalResult {
  journalId: string;
  alreadyPosted: boolean;
  netAmount: number;
  taxAmount: number;
}

function positiveId(value: unknown): number | null {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= 2147483647 ? n : null;
}

async function resolveCanonicalCompany(tx: JournalTx, opts: PostPosJournalOptions): Promise<number> {
  // Serialize requests for the same payment, and validate its persisted identity.
  const { rows } = await tx.execute<{
    company_id: number | null;
    payment_company_id: number | null;
    tenant_id: number | null;
    invoice_tenant_id: number | null;
    invoice_id: number | null;
    site_id: number | null;
    is_voided: boolean;
    amount_matches: boolean;
  }>(sql`
    SELECT COALESCE(i.company_id, t.company_id, p.company_id, ms.company_id) AS company_id,
           p.company_id AS payment_company_id, p.tenant_id, i.tenant_id AS invoice_tenant_id,
           p.invoice_id, p.site_id, p.is_voided,
           p.amount = ${opts.amountPaid}::numeric AS amount_matches
    FROM tenant_payments p
    LEFT JOIN tenant_invoices i ON i.id = p.invoice_id
    LEFT JOIN tenants t ON t.id = COALESCE(i.tenant_id, p.tenant_id)
    LEFT JOIN mall_sites ms ON ms.id = COALESCE(i.site_id, t.site_id, p.site_id)
    WHERE p.id = ${opts.paymentId}
    FOR UPDATE OF p
  `);
  const payment = rows[0];
  const companyId = positiveId(payment?.company_id);
  if (companyId === null || !payment) throw new Error("POS_CANONICAL_COMPANY_MISSING");
  if (payment.tenant_id !== opts.tenantId || payment.is_voided || !payment.amount_matches ||
      (payment.invoice_tenant_id != null && payment.invoice_tenant_id !== payment.tenant_id) ||
      (opts.invoiceId != null && opts.invoiceId !== payment.invoice_id) ||
      (opts.siteId != null && opts.siteId !== payment.site_id) ||
      (opts.companyId != null && opts.companyId !== companyId) ||
      (payment.payment_company_id != null && payment.payment_company_id !== companyId)) {
    throw new Error("POS_CANONICAL_PAYMENT_MISMATCH");
  }
  return companyId;
}

/**
 * Verify persisted details, not merely the header totals. A partial historical
 * entry must be reconciled separately; a retry must never certify or rewrite it.
 */
async function assertCompleteJournal(
  tx: JournalTx, entryId: number, companyId: number, opts: PostPosJournalOptions,
  correlationId: string, sourceModule: string, taxAmount: number, paymentMethod: string,
  expectedStatus: "draft" | "posted",
): Promise<void> {
  const { rows } = await tx.execute<{ complete: boolean }>(sql`
    SELECT (
      e.status::text = ${expectedStatus}
      AND e.correlation_id = ${correlationId}
      AND e.company_id = ${companyId}
      AND e.source::text = 'tenant_rent_payment'
      AND e.source_module = ${sourceModule}
      AND e.source_table = 'tenant_payments'
      AND e.source_id = ${opts.paymentId}
      AND e.total_debit = ${opts.amountPaid}::numeric
      AND e.total_credit = ${opts.amountPaid}::numeric
      AND (SELECT count(*) FROM accounting_entry_lines l WHERE l.entry_id=e.id) >= 2
      AND (SELECT COALESCE(sum(l.debit),0) FROM accounting_entry_lines l WHERE l.entry_id=e.id) = ${opts.amountPaid}::numeric
      AND (SELECT COALESCE(sum(l.credit),0) FROM accounting_entry_lines l WHERE l.entry_id=e.id) = ${opts.amountPaid}::numeric
      AND NOT EXISTS (
        SELECT 1 FROM accounting_entry_lines l WHERE l.entry_id=e.id
          AND (l.account_id IS NULL OR l.company_id IS DISTINCT FROM e.company_id
            OR l.debit < 0 OR l.credit < 0 OR (l.debit > 0 AND l.credit > 0))
      )
      AND NOT EXISTS (
        SELECT 1 FROM accounting_entry_lines l
        LEFT JOIN chart_of_accounts a ON a.id=l.account_id
        WHERE l.entry_id=e.id AND a.company_id IS DISTINCT FROM e.company_id
      )
      AND (SELECT COALESCE(sum(l.credit),0) FROM accounting_entry_lines l
           JOIN chart_of_accounts a ON a.id=l.account_id
           WHERE l.entry_id=e.id AND (a.code LIKE '4-1021-%' OR a.code LIKE '4-1025-%'))
        = ${opts.amountPaid}::numeric-${taxAmount}::numeric
      AND (SELECT COALESCE(sum(l.credit),0) FROM accounting_entry_lines l
           JOIN chart_of_accounts a ON a.id=l.account_id
           WHERE l.entry_id=e.id AND a.code LIKE '2-1020-%') = ${taxAmount}::numeric
      AND (SELECT count(*) FROM accounting_payments p WHERE p.entry_id=e.id) = 1
      AND (SELECT count(*) FROM accounting_payments p
           WHERE p.entry_id=e.id AND p.company_id=e.company_id
             AND p.source_module=e.source_module AND p.source_table=e.source_table AND p.source_id=e.source_id
             AND p.correlation_id=${"pay-"+correlationId} AND p.amount=${opts.amountPaid}::numeric
             AND p.currency='IDR' AND p.payment_method::text=${paymentMethod}) = 1
      AND (SELECT count(*) FROM tax_transactions t WHERE t.correlation_id=${"ppn-"+correlationId})
        = CASE WHEN ${taxAmount}::numeric > 0 THEN 1 ELSE 0 END
      AND (${taxAmount}::numeric = 0 OR EXISTS (
        SELECT 1 FROM tax_transactions t WHERE t.correlation_id=${"ppn-"+correlationId}
          AND t.company_id=e.company_id AND t.source_module=e.source_module
          AND t.source_table=e.source_table AND t.source_id=e.source_id
          AND t.tax_type::text='ppn' AND t.direction::text='out' AND t.status::text='posted'
          AND t.tax_rate=${PPN_RATE}::numeric AND t.tax_amount=${taxAmount}::numeric
          AND t.taxable_amount=${opts.amountPaid}::numeric-${taxAmount}::numeric
      ))
    ) IS TRUE AS complete
    FROM accounting_entries e WHERE e.id=${entryId}
  `);
  if (rows.length !== 1 || rows[0].complete !== true) throw new Error("POS_JOURNAL_INCOMPLETE_RECONCILIATION_REQUIRED");
}

export async function postPosPaymentJournal(opts: PostPosJournalOptions): Promise<PostPosJournalResult> {
  if (positiveId(opts.paymentId) === null || positiveId(opts.tenantId) === null ||
      !Number.isFinite(opts.amountPaid) || opts.amountPaid <= 0 ||
      !Number.isFinite(opts.transactionDate.getTime())) {
    throw new Error("POS_JOURNAL_INVALID_INPUT");
  }
  const prefix = opts.journalPrefix ?? "POS";
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(prefix)) throw new Error("POS_JOURNAL_INVALID_PREFIX");
  const transactionDateStr = opts.transactionDate.toISOString().slice(0, 10);
  const datePart = transactionDateStr.replace(/-/g, "");
  const correlationId = `${prefix}-${datePart}-${opts.paymentId}`;
  const taxAmount = Math.round((opts.amountPaid * PPN_RATE) / (1 + PPN_RATE));
  const netAmount = opts.amountPaid - taxAmount;
  const srcModule = opts.sourceModule ?? "pos_payment";
  const method = (opts.paymentMethod ?? "").toLowerCase();
  const isCash = CASH_METHODS.has(method);
  const journalType = isCash ? "cash" : "bank";
  const paymentMethodMapped = isCash ? "cash" : method === "qris" ? "qris" : "bank";
  const description =
    `${prefix} Payment — ${opts.businessName ?? "Tenant #" + opts.tenantId}` +
    (opts.invoiceNumber ? ` — ${opts.invoiceNumber}` : "") +
    ` — ${opts.receiptNumber}`;

  return db.transaction(async tx => {
    const companyId = await resolveCanonicalCompany(tx, opts);
    // The payment lock also prevents a changed date/prefix from silently
    // creating a second POS journal for the same payment.
    const existing = await tx.execute<{ id: number; correlation_id: string | null }>(sql`
      SELECT id, correlation_id FROM accounting_entries
      WHERE correlation_id=${correlationId}
        OR (source_table='tenant_payments' AND source_id=${opts.paymentId}
            AND source::text='tenant_rent_payment')
    `);
    if (existing.rows.length) {
      if (existing.rows.length !== 1 || existing.rows[0].correlation_id !== correlationId) {
        throw new Error("POS_JOURNAL_CONFLICT_RECONCILIATION_REQUIRED");
      }
      await assertCompleteJournal(tx, existing.rows[0].id, companyId, opts, correlationId,
        srcModule, taxAmount, paymentMethodMapped, "posted");
      return { journalId: correlationId, alreadyPosted: true, netAmount, taxAmount };
    }

    const lookupJournal = (type: string) => tx.execute<{ id: number; default_debit_account_id: number | null }>(sql`
      SELECT id, default_debit_account_id FROM accounting_journals
      WHERE company_id=${companyId} AND type::text=${type} ORDER BY id LIMIT 1
    `);
    let journal = (await lookupJournal(journalType)).rows[0];
    // Retain the existing bank-to-cash fallback; validate the fallback COA too.
    if (!journal && !isCash) journal = (await lookupJournal("cash")).rows[0];
    const journalId = positiveId(journal?.id);
    const debitId = positiveId(journal?.default_debit_account_id);
    if (journalId === null || debitId === null) throw new Error("POS_JOURNAL_OR_DEBIT_COA_MISSING");
    const debit = await tx.execute(sql`
      SELECT id FROM chart_of_accounts
      WHERE id=${debitId} AND company_id=${companyId} AND is_active IS TRUE
    `);
    if (debit.rows.length !== 1) throw new Error("POS_DEBIT_COA_INVALID");
    const revenue = await tx.execute<{ id: number }>(sql`
      SELECT id FROM chart_of_accounts
      WHERE company_id=${companyId} AND is_active IS TRUE
        AND (code LIKE '4-1021-%' OR code LIKE '4-1025-%')
      ORDER BY CASE WHEN code LIKE '4-1021-%' THEN 0 ELSE 1 END,id LIMIT 1
    `);
    const revenueId = positiveId(revenue.rows[0]?.id);
    if (revenueId === null || revenueId === debitId) throw new Error("POS_REVENUE_COA_MISSING_OR_INVALID");
    let taxId: number | null = null;
    if (taxAmount > 0) {
      const tax = await tx.execute<{ id: number }>(sql`
        SELECT id FROM chart_of_accounts
        WHERE company_id=${companyId} AND is_active IS TRUE AND code LIKE '2-1020-%'
        ORDER BY id LIMIT 1
      `);
      taxId = positiveId(tax.rows[0]?.id);
      if (taxId === null || taxId === debitId || taxId === revenueId) throw new Error("POS_TAX_COA_MISSING_OR_INVALID");
    }

    const year = transactionDateStr.slice(0,4);
    const numberPrefix = `${prefix}/${year}/`;
    // Entry numbers are global for prefix/year, not per company.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('tenant-pos-journal'), hashtext(${numberPrefix}))`);
    const max = await tx.execute<{ max_num: string | null }>(sql`
      SELECT MAX(split_part(entry_number,'/',3)::numeric)::text AS max_num
      FROM accounting_entries
      WHERE split_part(entry_number,'/',1)=${prefix} AND split_part(entry_number,'/',2)=${year}
        AND split_part(entry_number,'/',3) ~ '^[0-9]+$'
    `);
    const previous = Number(max.rows[0]?.max_num ?? 0);
    if (!Number.isSafeInteger(previous) || previous < 0 || previous === Number.MAX_SAFE_INTEGER) {
      throw new Error("POS_JOURNAL_SEQUENCE_INVALID");
    }
    const entryNumber = numberPrefix + String(previous+1).padStart(4,"0");
    const header = await tx.execute<{ id: number }>(sql`
      INSERT INTO accounting_entries
        (entry_number,journal_id,date,ref,description,status,source,source_module,source_table,source_id,
         total_debit,total_credit,company_id,correlation_id,created_at)
      VALUES (${entryNumber},${journalId},${transactionDateStr}::date,${opts.receiptNumber},${description},
        'draft','tenant_rent_payment',${srcModule},'tenant_payments',${opts.paymentId},
        ${opts.amountPaid},${opts.amountPaid},${companyId},${correlationId},NOW())
      RETURNING id
    `);
    const entryId = positiveId(header.rows[0]?.id);
    if (entryId === null) throw new Error("POS_JOURNAL_INSERT_FAILED");
    await tx.execute(sql`
      INSERT INTO accounting_entry_lines
        (entry_id,account_id,description,debit,credit,source_module,source_id,company_id)
      VALUES
        (${entryId},${debitId},${isCash?"Kas dan Bank":"Bank"},${opts.amountPaid},0,${srcModule},${opts.paymentId},${companyId}),
        (${entryId},${revenueId},'Pendapatan Sewa',0,${opts.amountPaid}::numeric-${taxAmount}::numeric,${srcModule},${opts.paymentId},${companyId})
    `);
    if (taxId !== null) {
      await tx.execute(sql`
        INSERT INTO accounting_entry_lines
          (entry_id,account_id,description,debit,credit,source_module,source_id,company_id)
        VALUES (${entryId},${taxId},'Hutang PPN Keluaran',0,${taxAmount},${srcModule},${opts.paymentId},${companyId})
      `);
    }

    // Match both supported accounting_payments schemas without DDL.
    // Older shared installations require additional typed columns.
    const columns = await tx.execute<{ attname: string }>(sql`
      SELECT attname FROM pg_attribute WHERE attrelid='accounting_payments'::regclass AND attnum>0 AND NOT attisdropped
    `);
    const names = new Set(columns.rows.map(row => row.attname));
    const optional = [
      ["payment_type", sql`'inbound'`],
      ["date", sql`${transactionDateStr}::date`],
      ["journal_id", sql`${journalId}`],
      ["partner_name", sql`${opts.businessName ?? null}`],
    ] as const;
    const extra = optional.filter(([name]) => names.has(name));
    await tx.execute(sql`
      INSERT INTO accounting_payments
        (entry_id,company_id,source_module,source_table,source_id,payment_method,amount,currency,
         paid_at,ref,description,correlation_id,created_at,updated_at
         ${sql.join(extra.map(([name]) => sql`, ${sql.identifier(name)}`),sql``)})
      VALUES (${entryId},${companyId},${srcModule},'tenant_payments',${opts.paymentId},
        ${paymentMethodMapped},${opts.amountPaid},'IDR',${opts.transactionDate.toISOString()}::timestamptz,
        ${opts.receiptNumber},${description},${"pay-"+correlationId},NOW(),NOW()
        ${sql.join(extra.map(([,value]) => sql`, ${value}`),sql``)})
    `);
    if (taxAmount > 0) {
      await tx.execute(sql`
        INSERT INTO tax_transactions
          (company_id,source_module,source_table,source_id,tax_type,tax_rate,taxable_amount,tax_amount,
           direction,period,status,correlation_id,ref,description,created_at,updated_at)
        VALUES (${companyId},${srcModule},'tenant_payments',${opts.paymentId},'ppn',${PPN_RATE},
          ${opts.amountPaid}::numeric-${taxAmount}::numeric,${taxAmount},'out',
          ${transactionDateStr.slice(0,7)},'posted',${"ppn-"+correlationId},
          ${entryNumber},${description},NOW(),NOW())
      `);
    }
    await assertCompleteJournal(tx, entryId, companyId, opts, correlationId, srcModule,
      taxAmount, paymentMethodMapped, "draft");
    const posted = await tx.execute<{ id: number }>(sql`
      UPDATE accounting_entries SET status='posted' WHERE id=${entryId} AND status='draft' RETURNING id
    `);
    if (posted.rows.length !== 1) throw new Error("POS_JOURNAL_POST_FAILED");
    await assertCompleteJournal(tx, entryId, companyId, opts, correlationId, srcModule,
      taxAmount, paymentMethodMapped, "posted");
    return { journalId: correlationId, alreadyPosted: false, netAmount, taxAmount };
  });
}
