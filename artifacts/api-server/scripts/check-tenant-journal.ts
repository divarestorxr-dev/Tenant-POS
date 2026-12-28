import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { reverseInvoiceJournal } from "../src/lib/reverse-invoice-journal";
import { db, pool } from "@workspace/db";
import { postTenantPaymentAccountingEntry as post } from "../src/lib/accounting-entry";

assert.equal(process.env.NODE_ENV, "test");
assert.equal(pool.options.max, 1);
assert.match(
  process.env.DATABASE_URL ?? "",
  /^postgresql:\/\/postgres@localhost\/postgres\?host=%2Ftmp%2F[a-z0-9-]+$/,
);
assert.equal(pool.options.connectionString, process.env.DATABASE_URL);
const q = (sql: string) => pool.query(sql);
try {
  await q(`
    SET search_path = pg_temp;
    CREATE TEMP TABLE companies(id int,code text);
    CREATE TEMP TABLE tenant_invoices(id int,tenant_id int,company_id int,use_ppn boolean);
    CREATE TEMP TABLE tenants(id int, company_id int);
    CREATE TEMP TABLE tenant_payments(id int,invoice_id int, company_id int,approval_status text,is_voided boolean);
    CREATE TEMP TABLE accounting_journals(id serial,company_id int,code text,name text,type text,default_debit_account_id int);
    CREATE TEMP TABLE chart_of_accounts(id int,company_id int,code text,name text);
    CREATE TEMP TABLE accounting_entries(id serial,branch_id int,division_id int,source_table text,entry_number text unique,journal_id int,date date,ref text,description text,status text,source text,source_module text,source_id int,total_debit numeric,total_credit numeric,company_id int,correlation_id text unique,created_at timestamptz);
    CREATE TEMP TABLE accounting_entry_lines(entry_id int,branch_id int,division_id int,company_id int,source_module text,source_table text,source_id int,account_id int,description text,debit numeric,credit numeric);
    CREATE TEMP TABLE accounting_payments(id serial,status text default 'completed',entry_id int,company_id int,source_module text,source_table text,source_id int check(source_id<>4),payment_method text,amount numeric,currency text,paid_at timestamptz,ref text,description text,correlation_id text unique,created_at timestamptz,updated_at timestamptz);
    INSERT INTO companies VALUES (5,'ERA');
    INSERT INTO tenant_invoices VALUES (1,1,5,false);
    INSERT INTO tenant_payments SELECT n,1,5,case when n=3 then 'pending_review' else 'approved' end,n=2 FROM generate_series(1,5)n;
    INSERT INTO chart_of_accounts VALUES (18,5,'1-1001','Kas dan Bank'),(19,5,'4-1010-ERA','Pendapatan Sewa Tenant'),(20,1,'4-1021-CST','Pendapatan Sewa Tenant');
  `);
  const send = (paymentId: number) =>
    post({
      paymentId,
      siteId: 1,
      paymentMethod: "transfer",
      transactionDate: new Date("2026-12-14T12:00:00Z"),
      amountPaid: 1000,
    });
  const count = async () =>
    (await q("select count(*)::int n from accounting_entries")).rows[0].n;
  await send(1);
  assert.equal(await count(), 0);
  const seed = readFileSync(
    new URL("../../../ops/tenant-pos-dev-era-bank.sql", import.meta.url),
    "utf8",
  );
  const guard = await pool.connect();
  try {
    await assert.rejects(guard.query(seed), /Explicit Tenant POS DEV/);
  } finally {
    guard.release();
  }
  await q("SET cst.tenant_pos_dev = 'on'");
  await q(seed);
  await q(seed);
  assert.equal(
    (await q("select count(*)::int n from accounting_journals")).rows[0].n,
    1,
  );
  await send(1);
  assert.equal(await count(), 1);
  await send(1);
  await send(2);
  await send(3);
  await send(4); // Forced failure on the final insert must roll back the whole journal.
  assert.equal(await count(), 1);
  assert.deepEqual(
    (
      await q(
        "select account_id,debit::int,credit::int from accounting_entry_lines order by account_id",
      )
    ).rows,
    [
      { account_id: 18, debit: 1000, credit: 0 },
      { account_id: 19, debit: 0, credit: 1000 },
    ],
  );
  assert.deepEqual(
    (await q("select source_id,amount::int from accounting_payments")).rows,
    [{ source_id: 1, amount: 1000 }],
  );
  // Simulate an invoice update failing after all contra lines have been written.
  await assert.rejects(
    db.transaction(async (tx) => {
      assert.ok(
        await reverseInvoiceJournal(tx, {
          id: 1,
          companyId: 5,
          amount: "1000",
          refundAmount: "0",
        }),
      );
      throw new Error("invoice update failed");
    }),
    /invoice update failed/,
  );
  assert.equal(await count(), 1);
  assert.equal(
    (await q("select status from accounting_payments where source_id=1"))
      .rows[0].status,
    "completed",
  );
  await q(`
    CREATE TYPE pg_temp.accounting_entry_source AS ENUM ('tenant_rent_payment');
    ALTER TABLE accounting_entries ALTER COLUMN source TYPE pg_temp.accounting_entry_source USING source::pg_temp.accounting_entry_source, ADD is_voided boolean, ADD is_reversed boolean;
    ALTER TABLE accounting_payments ADD payment_type text NOT NULL DEFAULT 'inbound', ADD journal_id int, ADD partner_name text, ADD date date;
  `);
  await send(5);
  assert.equal(await count(), 2);
  assert.equal(
    (
      await q(
        "select count(*)::int n from accounting_entries where status='posted' and total_debit=total_credit",
      )
    ).rows[0].n,
    2,
  );
  assert.equal(
    (await q("select payment_type from accounting_payments where source_id=5"))
      .rows[0].payment_type,
    "inbound",
  );
  const reverse = (id: number, companyId = 5) =>
    db.transaction(async (tx) => {
      return reverseInvoiceJournal(tx, {
        id,
        companyId,
        amount: "1000",
        refundAmount: "0",
      });
    });
  assert.equal(await reverse(2), null);
  await assert.rejects(reverse(1, 1), { status: 409 });
  await q("update accounting_payments set status='held' where source_id=1");
  await assert.rejects(reverse(1), { status: 409 });
  assert.equal(await count(), 2);
  assert.equal(
    (await q("select count(*)::int n from accounting_entry_lines")).rows[0].n,
    4,
  );
  await q(
    "update accounting_payments set status='completed' where source_id=1",
  );
  await q("update accounting_entry_lines set credit=999 where credit=1000");
  await assert.rejects(reverse(1), { status: 409 });
  assert.equal(await count(), 2);
  await q("update accounting_entry_lines set credit=1000 where credit=999");
  for (const id of [1, 5]) {
    assert.ok(await reverse(id));
    await assert.rejects(reverse(id), { status: 409 });
  }
  assert.equal(await count(), 4);
  assert.equal(
    (
      await q(
        "select count(*)::int n from accounting_payments where status='voided'",
      )
    ).rows[0].n,
    2,
  );
  assert.equal(
    (
      await q(
        "select count(*)::int n from accounting_entries where status='posted'",
      )
    ).rows[0].n,
    4,
  );
  assert.deepEqual(
    (
      await q(
        "select account_id from accounting_entry_lines group by account_id having sum(debit)<>sum(credit)",
      )
    ).rows,
    [],
  );
  console.log(
    "PASS reversal, duplicate refusal, mismatch, imbalance, late rollback, zero net per account",
  );
  console.log(
    "PASS compact, legacy, company isolation, balanced lines, replay, void, pending, missing bank, rollback",
  );
} finally {
  await pool.end();
}
