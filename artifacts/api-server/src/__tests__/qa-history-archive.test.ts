import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { makeAuthAgent } from "./helpers/agent";
import { getDefaultSiteId, getDefaultSiteCompanyId } from "./helpers/factory";
import { ARCHIVED_TEST_STATUS, writePaymentEvent } from "../lib/payment-events";

const prefix = "QA-ARCHIVE-" + Date.now().toString(36);
let owner: Awaited<ReturnType<typeof makeAuthAgent>>;
let site: number;
let company: number;
let archivedEvent: number;
let normalEvent: number;
let activeJournal: number;
let archiveJournal: number;
let sourceId: number;
let activeSourceId: number;
let mutationId: number;
let matchId: number;
const journalIds: number[] = [];
const eventIds: number[] = [];
const read = async (q: ReturnType<typeof sql>) => (await db.execute(q)).rows;
const journalPath = "/api/bank-reconciliation/journal-entries";
const scoped = (p: string) => owner.get(p).set("x-site-id", String(site));

beforeAll(async () => {
  owner = await makeAuthAgent("owner");
  site = await getDefaultSiteId();
  company = (await getDefaultSiteCompanyId())!;
  expect(company).toBeGreaterThan(0);
  const journal = (await read(sql`SELECT id FROM accounting_journals WHERE company_id=${company} ORDER BY id LIMIT 1`))[0];
  expect(journal).toBeDefined();
  const ids = await read(sql`SELECT COALESCE(MAX(source_id),0)+100000 AS next FROM finance_payment_events`);
  sourceId=Number(ids[0].next);
  activeSourceId=sourceId+1;
  for (const [name, status, amount] of [["A","posted",110],["B","draft",220],["OLD",ARCHIVED_TEST_STATUS,999]] as const) {
    const row = (await read(sql`INSERT INTO accounting_entries(entry_number,journal_id,date,description,status,source,source_module,source_table,source_id,total_debit,total_credit,company_id,correlation_id)
      VALUES(${prefix+"/"+name},${journal.id},'2026-12-01',${prefix+" "+name},${status},'tenant_rent_payment','pos_payment','tenant_payments',${sourceId+journalIds.length},${amount},${amount},${company},${prefix+"-"+name}) RETURNING id`))[0];
    const id=Number(row.id);
    journalIds.push(id);
    if(name==="A")activeJournal=id;
    if(name==="OLD")archiveJournal=id;
  }
  const insertEvent=async (sid:number, status:string,amount:number)=>{
    const r=await read(sql`INSERT INTO finance_payment_events(source_app,owner_app,source_module,source_table,source_id,owner_company_id,site_id,amount,direction,payment_method,payment_status)
      VALUES('tenant_pos','tenant_management','pos_sale','tenant_payments',${sid},${company},${site},${amount},'IN','cash',${status}) RETURNING id`);
    const id=Number(r[0].id);eventIds.push(id);return id;
  };
  archivedEvent=await insertEvent(sourceId,ARCHIVED_TEST_STATUS,999);
  normalEvent=await insertEvent(activeSourceId,"pending",110);
});
afterAll(async () => {
  if(mutationId) await db.execute(sql`DELETE FROM bank_reconciliation_matches WHERE mutation_id=${mutationId}`);
  if(mutationId) await db.execute(sql`DELETE FROM bank_mutations WHERE id=${mutationId}`);
  for(const id of eventIds) await db.execute(sql`DELETE FROM finance_payment_events WHERE id=${id}`);
  for(const id of journalIds) await db.execute(sql`DELETE FROM accounting_entries WHERE id=${id}`);
});

describe("historical test journal and payment event retention (disposable fixtures)", () => {
  it("excludes archived headers consistently from active list, count and full totals", async()=>{
    const r=await scoped(journalPath+"?search="+prefix+"&limit=1");
    expect(r.status,JSON.stringify(r.body)).toBe(200);
    expect(r.body.total).toBe(2);
    expect(r.body.data).toHaveLength(1);
    expect(Number(r.body.movements.totalDebit)).toBe(330);
    expect(Number(r.body.movements.totalCredit)).toBe(330);
    const page2=await scoped(journalPath+"?search="+prefix+"&limit=1&page=2");
    expect(page2.body.data).toHaveLength(1);
    expect(page2.body.data[0].id).not.toBe(r.body.data[0].id);
    expect([r.body.data[0].id,page2.body.data[0].id]).toContain(activeJournal);
    expect([r.body.data[0].id,page2.body.data[0].id]).not.toContain(archiveJournal);
  });
  it("retains archived header and numbering in a separately selected history",async()=>{
    const r=await scoped(journalPath+"?search="+prefix+"&history_scope=archived_test");
    expect(r.status,JSON.stringify(r.body)).toBe(200);expect(r.body.total).toBe(1);
    expect(r.body.data[0]).toMatchObject({id:archiveJournal,status:ARCHIVED_TEST_STATUS,journalId:prefix+"/OLD"});
    expect(Number(r.body.movements.totalDebit)).toBe(999);
    expect(Number(r.body.movements.totalCredit)).toBe(999);
    const active=await scoped(journalPath+"?search="+prefix+"/OLD");
    expect(active.body.total).toBe(0);
    expect((await scoped(journalPath+"?history_scope=invalid")).status).toBe(400);
  });
  it("preserves archived event even when its source is encountered again",async()=>{
    const before=await read(sql`SELECT to_jsonb(f)::text AS value FROM finance_payment_events f WHERE id=${archivedEvent}`);
    const input={sourceApp:"tenant_pos",ownerApp:"tenant_management",sourceModule:"pos_sale",sourceTable:"tenant_payments",sourceId,ownerCompanyId:company,siteId:site,amount:999,paymentMethod:"cash",paymentStatus:"confirmed",direction:"IN"};
    await writePaymentEvent(input);
    await writePaymentEvent({...input,amount:1000});
    const after=await read(sql`SELECT to_jsonb(f)::text AS value FROM finance_payment_events f WHERE source_app='tenant_pos' AND source_table='tenant_payments' AND source_id=${sourceId}`);
    expect(after).toEqual(before);
  });
  it("keeps ordinary event updates working and excludes archive from active KPI",async()=>{
    const baseline=await scoped("/api/bank-reconciliation/kpi");
    expect(baseline.status,JSON.stringify(baseline.body)).toBe(200);
    const activeCount=await read(sql`SELECT count(*)::int AS n FROM finance_payment_events WHERE owner_company_id=${company} AND site_id=${site} AND payment_status<>${ARCHIVED_TEST_STATUS}`);
    expect(baseline.body.paymentEvents.total).toBe(activeCount[0].n);
    await writePaymentEvent({sourceApp:"tenant_pos",ownerApp:"tenant_management",sourceModule:"pos_sale",sourceTable:"tenant_payments",sourceId:activeSourceId,ownerCompanyId:company,siteId:site,amount:110,paymentMethod:"cash",paymentStatus:"confirmed",direction:"IN"});
    const r=await read(sql`SELECT payment_status FROM finance_payment_events WHERE id=${normalEvent}`);
    expect(r[0].payment_status).toBe("confirmed");
  });
  it("loads mutation list using the Owner's authorized selected site", async()=>{
    const r=await scoped("/api/bank-reconciliation/mutations");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(Array.isArray(r.body)).toBe(true);
  });
  it("keeps an archived event out of reconciliation writes",async()=>{
    const row=(await read(sql`INSERT INTO bank_mutations(transaction_date,description,normalized_description,amount,direction,mutation_key,status,company_id,site_id)
      VALUES('2026-12-01',${prefix},${prefix},999,'IN',${prefix},'unmatched',${company},${site}) RETURNING id`))[0];
    mutationId=Number(row.id);
    const siteList=await scoped("/api/bank-reconciliation/mutations");
    expect(siteList.status, JSON.stringify(siteList.body)).toBe(200);
    expect(siteList.body).toEqual(expect.arrayContaining([expect.objectContaining({id:mutationId,siteId:site,companyId:company})]));
    const route="/api/bank-reconciliation/"+mutationId;
    const rejected=await owner.post(route+"/manual-match").set("x-site-id",String(site)).set("x-company-id",String(company)).send({candidateType:"payment_event",candidateId:archivedEvent});
    expect(rejected.status).toBe(409);
    expect((await read(sql`SELECT count(*)::int AS n FROM bank_reconciliation_matches WHERE mutation_id=${mutationId}`))[0].n).toBe(0);
    const m=(await read(sql`INSERT INTO bank_reconciliation_matches(mutation_id,candidate_type,candidate_id,status) VALUES(${mutationId},'payment_event',${archivedEvent},'candidate') RETURNING id`))[0];
    matchId=Number(m.id);
    const approval=await owner.post(route+"/approve").set("x-site-id",String(site)).set("x-company-id",String(company)).send({matchId});
    expect(approval.status).toBe(404);
    expect((await read(sql`SELECT status FROM bank_mutations WHERE id=${mutationId}`))[0].status).toBe("unmatched");
    expect((await read(sql`SELECT payment_status FROM finance_payment_events WHERE id=${archivedEvent}`))[0].payment_status).toBe(ARCHIVED_TEST_STATUS);
  });
});
