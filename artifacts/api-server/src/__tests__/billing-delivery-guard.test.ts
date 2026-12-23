import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@workspace/db";
import { usersTable, waLogsTable, ownerNotificationContacts } from "@workspace/db/schema";
import { and, eq } from "drizzle-orm";
import { sendGuardedBilling } from "../lib/billing-delivery-guard";

const mocks = vi.hoisted(() => ({ statuses: new Map<string,string>(), send: vi.fn() }));
vi.mock("../lib/whatsapp-gateway-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/whatsapp-gateway-client")>()),
  getTenantPosMessageStatus: async (id: string) => mocks.statuses.get(id) ?? "unknown",
  sendGatewayText: mocks.send,
}));
const tenant = 987654321;
const phone = "6281111111111";
const owner = "6281111111199";
const id = (i: number) => "00000000-0000-4000-8000-" + String(i).padStart(12,"0");
const params = { billingScope:{tenantId:tenant,siteId:987654321}, phone, businessName:"Synthetic QA", invoiceNumber:"QA-001" };
async function clean(){
  await db.delete(waLogsTable).where(eq(waLogsTable.tenantId,tenant));
  await db.delete(ownerNotificationContacts).where(eq(ownerNotificationContacts.userId,"billing-guard-qa-owner"));
  await db.delete(usersTable).where(eq(usersTable.id,"billing-guard-qa-owner"));
}
async function history(status = "sent") {
  for (const [i,hour] of [[1,90],[2,60],[3,30]]){
    mocks.statuses.set(id(i),status);
    await db.insert(waLogsTable).values({tenantId:tenant,siteId:tenant,phone,messageType:"billing_delivery_guard",status:"queued",errorMessage:"gateway:"+id(i),createdAt:new Date(Date.now()-hour*3600000)});
  }
}
beforeEach(async () => {
  await clean();
  vi.unstubAllEnvs();
  mocks.statuses.clear(); mocks.send.mockReset();
  mocks.send.mockResolvedValue({ok:true,queued:true,messageId:id(99)});
  await db.insert(usersTable).values({id:"billing-guard-qa-owner",name:"QA owner",role:"owner",status:"active"});
  await db.insert(ownerNotificationContacts).values({userId:"billing-guard-qa-owner",verifiedPhone:owner,verifiedAt:new Date()});
});
afterAll(async()=>{vi.unstubAllEnvs();await clean();});
describe("receipt-aware billing integration (isolated DB, mocked gateway)", () => {
  it("holds billing, claims one owner alert, and deduplicates repeated runs", async()=>{
    await history();
    const [a,b] = await Promise.all([sendGuardedBilling(params,"QA billing","reminder"),sendGuardedBilling(params,"QA billing","reminder")]);
    expect(a.skipped && b.skipped).toBe(true);
    await sendGuardedBilling(params,"QA billing","reminder");
    const calls=mocks.send.mock.calls;
    expect(calls.filter(c=>c[0]===phone)).toHaveLength(0);
    expect(calls.filter(c=>c[0]===owner)).toHaveLength(1);
    const holds=await db.select().from(waLogsTable).where(and(eq(waLogsTable.tenantId,tenant),eq(waLogsTable.messageType,"billing_delivery_hold")));
    expect(holds).toHaveLength(1);
  });
  it("falls back to configured admin group if no verified Owner phone exists",async()=>{
    await history();
    await db.update(ownerNotificationContacts).set({verifiedAt:null}).where(eq(ownerNotificationContacts.userId,"billing-guard-qa-owner"));
    vi.stubEnv("ADMIN_WA_GROUP","123456789-987654321@g.us");
    await sendGuardedBilling(params,"QA","reminder");
    await sendGuardedBilling(params,"QA","reminder");
    expect(mocks.send.mock.calls.filter(c=>c[0]==="123456789-987654321@g.us")).toHaveLength(1);
    expect(mocks.send.mock.calls.filter(c=>c[0]===owner || c[0]===phone)).toHaveLength(0);
  });
  it("does not suppress an unrelated site or changed number",async()=>{
    await history();
    const result=await sendGuardedBilling({...params,billingScope:{...params.billingScope,siteId:tenant-1}},"QA","reminder");
    expect(result.ok && !result.skipped).toBe(true);
    expect(mocks.send.mock.calls.some(c=>c[0]===phone)).toBe(true);
  });
  it("unknown receipts do not cause a hold",async()=>{
    await history("unknown");
    const result=await sendGuardedBilling(params,"QA","reminder");
    expect(result.skipped).not.toBe(true);
    expect(mocks.send.mock.calls.some(c=>c[0]===phone)).toBe(true);
  });
  it("verified delivery clears the hold then resumes billing",async()=>{
    await history();
    await sendGuardedBilling(params,"QA","reminder");
    mocks.statuses.set(id(3),"delivered");
    const result=await sendGuardedBilling(params,"QA","reminder");
    expect(result.skipped).not.toBe(true);
    expect(mocks.send.mock.calls.some(c=>c[0]===phone)).toBe(true);
    const [hold]=await db.select().from(waLogsTable).where(and(eq(waLogsTable.tenantId,tenant),eq(waLogsTable.messageType,"billing_delivery_hold")));
    expect(hold?.status).toBe("recovered");
  });
  it("normal repeated billing uses the same gateway idempotency key",async()=>{
    await sendGuardedBilling(params,"QA","reminder");
    await sendGuardedBilling(params,"QA","reminder");
    expect(mocks.send.mock.calls[0]?.[2]).toBe(mocks.send.mock.calls[1]?.[2]);
    const rows=await db.select().from(waLogsTable).where(and(eq(waLogsTable.tenantId,tenant),eq(waLogsTable.messageType,"billing_delivery_guard")));
    expect(rows).toHaveLength(1);
  });
  it("refuses missing tenant scope",async()=>{
    expect((await sendGuardedBilling({...params,billingScope:undefined},"QA","reminder")).ok).toBe(false);
    expect(mocks.send).not.toHaveBeenCalled();
  });
});
