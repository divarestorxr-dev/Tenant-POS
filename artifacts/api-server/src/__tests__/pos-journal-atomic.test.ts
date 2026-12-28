import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { companiesTable, mallSitesTable } from "@workspace/db/schema";
import { createTestTenant, createTestBooking, createTestPayment, cleanupAll } from "./helpers/factory";
import { postPosPaymentJournal, type PostPosJournalOptions } from "../lib/pos-journal";

const companyIds: number[] = [];
const siteIds: number[] = [];
const prefix = "QA74-" + randomUUID().replace(/-/g, "").slice(0, 10);
type Missing = "journal" | "debit" | "revenue" | "tax" | "inactive-debit" | null;

async function fixture(missing: Missing = null, amount = 111000) {
  const code = "QA74-" + randomUUID();
  const [company] = await db.insert(companiesTable).values({ code, name: code }).returning();
  companyIds.push(company.id);
  const [site] = await db.insert(mallSitesTable).values({ code, name: code, companyId: company.id }).returning();
  siteIds.push(site.id);
  async function account(accountCode: string, active = true) {
    const row = await db.execute<{ id: number }>(sql`
      INSERT INTO chart_of_accounts(company_id, code, name, is_active)
      VALUES (${company.id},${accountCode},${accountCode},${active}) RETURNING id
    `);
    return row.rows[0].id;
  }
  const debitId = missing === "debit" ? null : await account("1-1000-QA74", missing !== "inactive-debit");
  if (missing !== "revenue") await account("4-1021-QA74");
  if (missing !== "tax") await account("2-1020-QA74");
  if (missing !== "journal") {
    await db.execute(sql`
      INSERT INTO accounting_journals(company_id,code,name,type,default_debit_account_id)
      VALUES (${company.id},${code},${code},'cash',${debitId})
    `);
  }
  const tenant = await createTestTenant({ siteId: site.id, companyId: company.id, phone: null });
  const booking = await createTestBooking(tenant.id, { siteId: site.id, companyId: company.id });
  const payment = await createTestPayment(tenant.id, booking.id, {
    siteId: site.id, companyId: company.id, amount: String(amount), receiptNumber: code, paymentNumber: code,
  });
  const opts: PostPosJournalOptions = {
    paymentId: payment.id, tenantId: tenant.id, siteId: site.id, companyId: company.id,
    amountPaid: amount, businessName: "Synthetic QA", paymentMethod: "tunai",
    transactionDate: new Date("2026-12-14T00:00:00Z"), receiptNumber: code, journalPrefix: prefix,
  };
  return { opts, company, site, tenant, booking, debitId, correlation: prefix + "-20261214-" + payment.id };
}

async function snapshot(companyId: number) {
  const { rows } = await db.execute<{
    entries: number; posted: number; lines: number; debit: string; credit: string; payments: number; taxes: number;
  }>(sql`
    SELECT
      (SELECT count(*)::int FROM accounting_entries e WHERE e.company_id=${companyId}) AS entries,
      (SELECT count(*)::int FROM accounting_entries e WHERE e.company_id=${companyId} AND e.status::text='posted') AS posted,
      (SELECT count(*)::int FROM accounting_entry_lines l JOIN accounting_entries e ON e.id=l.entry_id WHERE e.company_id=${companyId}) AS lines,
      (SELECT COALESCE(sum(l.debit),0)::text FROM accounting_entry_lines l JOIN accounting_entries e ON e.id=l.entry_id WHERE e.company_id=${companyId}) AS debit,
      (SELECT COALESCE(sum(l.credit),0)::text FROM accounting_entry_lines l JOIN accounting_entries e ON e.id=l.entry_id WHERE e.company_id=${companyId}) AS credit,
      (SELECT count(*)::int FROM accounting_payments p WHERE p.company_id=${companyId}) AS payments,
      (SELECT count(*)::int FROM tax_transactions t WHERE t.company_id=${companyId}) AS taxes
  `);
  return rows[0];
}
const empty = { entries: 0, posted: 0, lines: 0, debit: "0", credit: "0", payments: 0, taxes: 0 };

afterAll(async () => {
  // Cleanup only the fixture companies and rows created by this suite.
  for (const id of companyIds) {
    await db.execute(sql`DELETE FROM tax_transactions WHERE company_id=${id}`);
    await db.execute(sql`DELETE FROM accounting_payments WHERE company_id=${id}`);
    await db.execute(sql`DELETE FROM accounting_entry_lines WHERE entry_id IN (SELECT id FROM accounting_entries WHERE company_id=${id})`);
    await db.execute(sql`DELETE FROM accounting_entries WHERE company_id=${id}`);
    await db.execute(sql`DELETE FROM accounting_journals WHERE company_id=${id}`);
    await db.execute(sql`DELETE FROM chart_of_accounts WHERE company_id=${id}`);
  }
  await cleanupAll();
  for (const id of siteIds) await db.execute(sql`DELETE FROM mall_sites WHERE id=${id}`);
  for (const id of companyIds) await db.execute(sql`DELETE FROM companies WHERE id=${id}`);
});

describe("POS journal atomicity (synthetic database fixtures only)", () => {
  it("commits balanced header, lines, payment and PPN once, including retry", async () => {
    const f = await fixture();
    const first = await postPosPaymentJournal(f.opts);
    expect(first).toEqual({ journalId: f.correlation, alreadyPosted: false, netAmount: 100000, taxAmount: 11000 });
    const expected = { entries: 1, posted: 1, lines: 3, debit: "111000", credit: "111000", payments: 1, taxes: 1 };
    expect(await snapshot(f.company.id)).toEqual(expected);
    expect((await postPosPaymentJournal(f.opts)).alreadyPosted).toBe(true);
    expect(await snapshot(f.company.id)).toEqual(expected);
    const columns = await db.execute<{ attname: string }>(sql`SELECT attname FROM pg_attribute WHERE attrelid='accounting_payments'::regclass AND attnum>0 AND NOT attisdropped`);
    if (columns.rows.some(r => r.attname === "payment_type")) {
      const detail = await db.execute(sql`SELECT payment_type::text AS payment_type, date::text AS date, partner_name, journal_id FROM accounting_payments WHERE company_id=${f.company.id}`);
      expect(detail.rows[0]).toMatchObject({ payment_type: "inbound", date: "2026-12-14", partner_name: "Synthetic QA" });
      expect(Number(detail.rows[0].journal_id)).toBeGreaterThan(0);
    }
  });

  it.each([
    ["journal", "POS_JOURNAL_OR_DEBIT_COA_MISSING"],
    ["debit", "POS_JOURNAL_OR_DEBIT_COA_MISSING"],
    ["revenue", "POS_REVENUE_COA_MISSING_OR_INVALID"],
    ["tax", "POS_TAX_COA_MISSING_OR_INVALID"],
    ["inactive-debit", "POS_DEBIT_COA_INVALID"],
  ] as const)("does not post when required %s configuration is absent", async (missing, error) => {
    const f = await fixture(missing);
    await expect(postPosPaymentJournal(f.opts)).rejects.toThrow(error);
    expect(await snapshot(f.company.id)).toEqual(empty);
  });

  it("validates the persisted amount and canonical company before posting", async () => {
    const f = await fixture();
    await expect(postPosPaymentJournal({ ...f.opts, amountPaid: 1000 })).rejects.toThrow("POS_CANONICAL_PAYMENT_MISMATCH");
    await expect(postPosPaymentJournal({ ...f.opts, companyId: f.company.id+1 })).rejects.toThrow("POS_CANONICAL_PAYMENT_MISMATCH");
    expect(await snapshot(f.company.id)).toEqual(empty);
  });

  it("serializes concurrent retries of the same payment", async () => {
    const f = await fixture();
    const result = await Promise.all([postPosPaymentJournal(f.opts), postPosPaymentJournal(f.opts)]);
    expect(result.map(r => r.alreadyPosted).sort()).toEqual([false, true]);
    expect(await snapshot(f.company.id)).toMatchObject({ entries: 1, posted: 1, lines: 3, payments: 1, taxes: 1 });
  });

  it("handles fractional gross amounts with exact numeric line totals", async () => {
    const f = await fixture(null, 100.11);
    await postPosPaymentJournal(f.opts);
    const s = await snapshot(f.company.id);
    expect(Number(s.debit)).toBe(100.11);
    expect(Number(s.credit)).toBe(100.11);
    expect(s).toMatchObject({ entries: 1, posted: 1, lines: 3, payments: 1, taxes: 1 });
  });

  it("does not create PPN row when the preserved rounding formula yields zero", async () => {
    const f = await fixture("tax", 1);
    const result = await postPosPaymentJournal(f.opts);
    expect(result.taxAmount).toBe(0);
    expect(await snapshot(f.company.id)).toEqual({ entries: 1, posted: 1, lines: 2, debit: "1", credit: "1", payments: 1, taxes: 0 });
  });

  it("rolls back all newly created accounting records if a tax row conflicts", async () => {
    const f = await fixture();
    // Pre-existing synthetic inconsistent tax record is intentionally preserved.
    await db.execute(sql`
      INSERT INTO tax_transactions(company_id,tax_type,correlation_id,source_id,source_table,tax_amount)
      VALUES (${f.company.id},'ppn',${"ppn-"+f.correlation},${f.opts.paymentId},'tenant_payments',1)
    `);
    const before = await snapshot(f.company.id);
    expect(before).toEqual({ ...empty, taxes: 1 });
    await expect(postPosPaymentJournal(f.opts)).rejects.toThrow();
    expect(await snapshot(f.company.id)).toEqual(before);
  });

  it("does not certify, repair or duplicate an incomplete historical fixture", async () => {
    const f = await fixture();
    const original = await postPosPaymentJournal(f.opts);
    // Deliberately incomplete synthetic history, never a live record.
    await db.execute(sql`DELETE FROM accounting_payments WHERE company_id=${f.company.id}`);
    const before = await snapshot(f.company.id);
    await expect(postPosPaymentJournal(f.opts)).rejects.toThrow("POS_JOURNAL_INCOMPLETE_RECONCILIATION_REQUIRED");
    await expect(postPosPaymentJournal({ ...f.opts, transactionDate: new Date("2026-12-15T00:00:00Z") })).rejects.toThrow("POS_JOURNAL_CONFLICT_RECONCILIATION_REQUIRED");
    expect(original.alreadyPosted).toBe(false);
    expect(await snapshot(f.company.id)).toEqual(before);
  });
});
