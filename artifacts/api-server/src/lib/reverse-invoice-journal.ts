import type { db } from "@workspace/db";
import { sql } from "drizzle-orm";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

function conflict(): never {
  throw Object.assign(
    new Error(
      "Jurnal invoice tidak cocok. Void dihentikan untuk pemeriksaan Finance.",
    ),
    { status: 409 },
  );
}

// Caller holds the same tenant_payments row lock as the invoice posting worker.
// Preserve the source journal and create a separate, traceable contra entry.
export async function reverseInvoiceJournal(
  tx: Transaction,
  payment: {
    id: number;
    companyId: number | null;
    amount: string;
    refundAmount: string;
  },
) {
  const id = payment.id;
  const correlation = `tenant_payment_${id}`;
  const reversal = `void_tenant_payment_${id}`;
  const entries = await tx.execute(sql`
    SELECT e.id,e.company_id,e.correlation_id,
      (e.status='posted' AND e.source='tenant_rent_payment' AND e.source_id=${id}
       AND e.source_module IN ('payment_proof_approval','direct_invoice_payment')
       AND e.total_debit=e.total_credit AND e.total_debit=${payment.amount}::numeric
       AND e.total_debit>0
       AND NOT coalesce((to_jsonb(e)->>'is_reversed')::boolean,false)
       AND NOT coalesce((to_jsonb(e)->>'is_voided')::boolean,false)) AS valid
    FROM accounting_entries e
    WHERE e.correlation_id IN (${correlation},${reversal})
       OR (e.source='tenant_rent_payment' AND e.source_id=${id})
    FOR UPDATE
  `);
  const original = entries.rows[0];
  if (!original) {
    const orphan = await tx.execute(
      sql`SELECT id FROM accounting_payments WHERE correlation_id=${"pay-tenant-" + id}
        OR (source_table='tenant_payments' AND source_id=${id}) LIMIT 1`,
    );
    if (orphan.rows.length) conflict();
    return null;
  }
  if (
    entries.rows.length !== 1 ||
    original.correlation_id !== correlation ||
    !original.valid ||
    !payment.companyId ||
    original.company_id !== payment.companyId ||
    Number(payment.refundAmount) !== 0
  )
    conflict();
  const originalId = Number(original.id);
  const lines = await tx.execute(sql`
    SELECT l.account_id,l.debit,l.credit FROM accounting_entry_lines l
    WHERE l.entry_id=${originalId} FOR UPDATE
  `);
  if (lines.rows.length < 2) conflict();
  const created = await tx.execute(sql`
    INSERT INTO accounting_entries
      (entry_number,journal_id,date,ref,description,status,source,source_module,source_table,
       source_id,total_debit,total_credit,company_id,branch_id,division_id,correlation_id,created_at)
    SELECT ${"VOID-TENANT-" + id},e.journal_id,(now() AT TIME ZONE 'Asia/Jakarta')::date,e.ref,
      'Void ' || e.entry_number,'draft',e.source,'tenant_invoice_void','accounting_entries',
      NULL,e.total_credit,e.total_debit,e.company_id,e.branch_id,e.division_id,${reversal},now()
    FROM accounting_entries e WHERE e.id=${originalId}
    RETURNING id
  `);
  const entryId = Number(created.rows[0]?.id);
  if (!entryId) conflict();
  const mirrored = await tx.execute(sql`
    WITH reversed AS (
      INSERT INTO accounting_entry_lines
        (entry_id,account_id,description,debit,credit,company_id,branch_id,division_id,source_module,source_table,source_id)
      SELECT ${entryId},l.account_id,'Void ' || coalesce(l.description,''),l.credit,l.debit,
         ${payment.companyId},l.branch_id,l.division_id,'tenant_invoice_void','accounting_entries',${originalId}
      FROM accounting_entry_lines l JOIN chart_of_accounts a ON a.id=l.account_id
      WHERE l.entry_id=${originalId} AND a.company_id=${payment.companyId}
        AND (l.company_id IS NULL OR l.company_id=${payment.companyId})
        AND l.debit>=0 AND l.credit>=0 AND (l.debit=0 OR l.credit=0)
      RETURNING debit,credit
    )
    SELECT count(*)=${lines.rows.length} AND sum(debit)=${payment.amount}::numeric
      AND sum(credit)=${payment.amount}::numeric AS valid FROM reversed
  `);
  if (!mirrored.rows[0]?.valid) conflict();
  const marked = await tx.execute(sql`
    UPDATE accounting_payments SET status='voided',updated_at=now()
    WHERE entry_id=${originalId} AND company_id=${payment.companyId}
      AND source_table='tenant_payments' AND source_id=${id}
      AND correlation_id=${"pay-tenant-" + id} AND status='completed' AND amount=${payment.amount}::numeric
    RETURNING id
  `);
  if (marked.rows.length !== 1) conflict();
  const posted =
    await tx.execute(sql`UPDATE accounting_entries SET status='posted'
    WHERE id=${entryId} AND status='draft' RETURNING id`);
  if (posted.rows.length !== 1) conflict();
  return entryId;
}
