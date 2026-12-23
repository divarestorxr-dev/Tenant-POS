import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { db } from "@workspace/db";
import { usersTable, waLogsTable, ownerNotificationContacts } from "@workspace/db/schema";
import { and, eq } from "drizzle-orm";
import { sendGuardedBilling } from "../lib/billing-delivery-guard";
import { lockOwnerContactFixtures } from "./helpers/owner-contact-fixture-lock";

const mocks = vi.hoisted(() => ({ statuses: new Map<string,string>(), send: vi.fn(), privateSend:vi.fn(), privateAvailable:vi.fn(()=>true) }));
vi.mock("../lib/whatsapp-gateway-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/whatsapp-gateway-client")>()),
  getTenantPosMessageStatus: async (id: string) => mocks.statuses.get(id) ?? "unknown",
  sendGatewayText: mocks.send,
  isCstWaGatewayConfigured:()=>true,
}));
vi.mock("../lib/owner-private-whatsapp",()=>({ownerPrivateTransportAvailable:mocks.privateAvailable,sendPrivateOwnerText:mocks.privateSend}));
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
let unlock:undefined|(()=>Promise<void>);
beforeEach(async () => {
  unlock=await lockOwnerContactFixtures();
  await clean();
  vi.unstubAllEnvs();
  mocks.statuses.clear(); mocks.send.mockReset(); mocks.privateSend.mockReset(); mocks.privateAvailable.mockReset(); mocks.privateAvailable.mockReturnValue(true);
  mocks.send.mockResolvedValue({ok:true,queued:true,messageId:id(99)});
  mocks.privateSend.mockResolvedValue({ok:true,queued:true,messageId:id(199)});
  await db.insert(usersTable).values({id:"billing-guard-qa-owner",name:"QA owner",role:"owner",status:"active"});
  await db.insert(ownerNotificationContacts).values({userId:"billing-guard-qa-owner",verifiedPhone:owner,verifiedAt:new Date()});
});
afterEach(async()=>{
  try {vi.unstubAllEnvs();await clean();}
  finally {const release=unlock;unlock=undefined;await release?.();}
});
describe("receipt-aware billing integration (isolated DB, mocked gateway)", () => {
  it("holds billing, claims one owner alert, and deduplicates repeated runs", async()=>{
    await history();
    const [a,b] = await Promise.all([sendGuardedBilling(params,"QA billing","reminder"),sendGuardedBilling(params,"QA billing","reminder")]);
    expect(a.skipped && b.skipped).toBe(true);
    await sendGuardedBilling(params,"QA billing","reminder");
    const calls=mocks.send.mock.calls;
    expect(calls.filter(c=>c[0]===phone)).toHaveLength(0);
    expect(calls.filter(c=>c[0]===owner)).toHaveLength(0);
    expect(mocks.privateSend.mock.calls.filter(c=>c[0]===owner)).toHaveLength(1);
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
    expect(mocks.privateSend).not.toHaveBeenCalled();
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
  it("normal concurrent and sequential billing makes a single gateway POST and durable claim",async()=>{
    const results=await Promise.all(Array.from({length:8},()=>sendGuardedBilling(params,"QA","reminder")));
    expect(results.filter(x=>!x.skipped && x.ok)).toHaveLength(1);
    expect((await sendGuardedBilling(params,"QA","reminder")).skipped).toBe(true);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    const day=new Date().toLocaleDateString("en-CA",{timeZone:"Asia/Jakarta"});
    const legacyKey="tenant-billing-"+createHash("sha256").update([tenant,phone,params.invoiceNumber,"reminder",day].join("|")).digest("hex");
    expect(mocks.send.mock.calls[0]?.[2]).toBe(legacyKey);
    const claims=await db.select().from(waLogsTable).where(and(eq(waLogsTable.tenantId,tenant),eq(waLogsTable.messageType,"billing_send_claim")));
    expect(claims).toHaveLength(1);expect(claims[0].status).toBe("queued");
    const rows=await db.select().from(waLogsTable).where(and(eq(waLogsTable.tenantId,tenant),eq(waLogsTable.messageType,"billing_delivery_guard")));
    expect(rows).toHaveLength(1);
  });
  it("never falls back to public WA for verified Owner when private route unavailable",async()=>{
    await history(); mocks.privateAvailable.mockReturnValue(false);
    expect((await sendGuardedBilling(params,"QA","reminder")).skipped).toBe(true);
    expect(mocks.send).not.toHaveBeenCalled();expect(mocks.privateSend).not.toHaveBeenCalled();
    const alerts=await db.select().from(waLogsTable).where(and(eq(waLogsTable.tenantId,tenant),eq(waLogsTable.messageType,"billing_owner_alert")));
    expect(alerts).toHaveLength(0);
    mocks.privateAvailable.mockReturnValue(true);
    expect((await sendGuardedBilling(params,"QA","reminder")).skipped).toBe(true);
    expect(mocks.privateSend).toHaveBeenCalledTimes(1);
  });
  it("a timeout/ambiguous submission blocks retries on same and next WIB day",async()=>{
    mocks.send.mockResolvedValueOnce({ok:false,error:"timeout"});
    expect((await sendGuardedBilling(params,"QA","reminder")).ok).toBe(false);
    expect((await sendGuardedBilling(params,"QA","reminder")).skipped).toBe(true);
    const t=Date.now();vi.useFakeTimers({toFake:["Date"]});
    try {
      vi.setSystemTime(t+86400000);
      const result=await sendGuardedBilling(params,"QA","reminder");
      expect(result.skipped).toBe(true);expect(result.error).toContain("belum terkonfirmasi");
      expect(mocks.send).toHaveBeenCalledTimes(1);
    } finally {vi.useRealTimers();}
  });
  it("durable claimed row left by interrupted process blocks same and next day",async()=>{
    mocks.send.mockImplementationOnce(async()=>{
      const [row]=await db.select().from(waLogsTable).where(and(eq(waLogsTable.tenantId,tenant),eq(waLogsTable.messageType,"billing_send_claim")));
      expect(row.status).toBe("claimed");return {ok:true,queued:true,messageId:id(99)};
    });
    await sendGuardedBilling(params,"QA","reminder");
    // Simulate the durable state at process interruption before POST ACK persistence.
    const [claim]=await db.select().from(waLogsTable).where(and(eq(waLogsTable.tenantId,tenant),eq(waLogsTable.messageType,"billing_send_claim")));
    await db.update(waLogsTable).set({status:"claimed",errorMessage:claim.errorMessage!.split("|gateway:")[0]}).where(eq(waLogsTable.id,claim.id));
    await db.delete(waLogsTable).where(and(eq(waLogsTable.tenantId,tenant),eq(waLogsTable.messageType,"billing_delivery_guard")));
    mocks.send.mockClear();
    const t=Date.now();vi.useFakeTimers({toFake:["Date"]});
    try {
      vi.setSystemTime(t+86400000);
      expect((await sendGuardedBilling(params,"QA","reminder")).skipped).toBe(true);
      expect(mocks.send).not.toHaveBeenCalled();
    }finally{vi.useRealTimers();}
  });
  it("later positive receipt clears prior-day pending claim without replaying prior key",async()=>{
    await sendGuardedBilling(params,"QA","reminder");
    const t=Date.now();vi.useFakeTimers({toFake:["Date"]});
    try {
      vi.setSystemTime(t+86400000);
      expect((await sendGuardedBilling(params,"QA","reminder")).skipped).toBe(true);
      mocks.statuses.set(id(99),"delivered");
      mocks.send.mockResolvedValueOnce({ok:true,queued:true,messageId:id(100)});
      expect((await sendGuardedBilling(params,"QA","reminder")).skipped).not.toBe(true);
      expect(mocks.send).toHaveBeenCalledTimes(2);
      expect(mocks.send.mock.calls[0][2]).not.toBe(mocks.send.mock.calls[1][2]);
    }finally{vi.useRealTimers();}
  });
  it("gateway duplicate is skipped to prevent second admin group notification",async()=>{
    mocks.send.mockResolvedValueOnce({ok:true,queued:true,duplicate:true,messageId:id(99)});
    expect((await sendGuardedBilling(params,"QA","reminder")).skipped).toBe(true);
    expect((await sendGuardedBilling(params,"QA","reminder")).skipped).toBe(true);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });
  it("actual interrupted child process leaves one durable claim; independent restart never POSTs",async()=>{
    const cli=fileURLToPath(new URL("../../../../lib/db/node_modules/.bin/tsx",import.meta.url));
    const fixture=fileURLToPath(new URL("./helpers/billing-claim-process-fixture.ts",import.meta.url));
    const child=(mode:string)=>new Promise<{code:number|null;out:string}>((resolve,reject)=>{
      const p=spawn(cli,[fixture,mode],{env:{...process.env,NODE_ENV:"test",APP_ENV:"development",
        DISABLE_WHATSAPP_SEND:"true",CST_WA_GATEWAY_URL:"https://wa.example.test",CST_WA_GATEWAY_TOKEN:"fixture-only"},
        stdio:["ignore","pipe","pipe"]});
      let out="";p.stdout.on("data",b=>out+=String(b));p.stderr.on("data",b=>out+=String(b));
      p.once("error",reject);p.once("exit",code=>resolve({code,out}));
    });
    const interrupted=await child("interrupt");
    expect(interrupted.code,interrupted.out).toBe(77);
    expect(interrupted.out).toContain("DURABLE_PRE_POST_CLAIM");
    const resumed=await child("resume");
    expect(resumed.code,resumed.out).toBe(0);
    expect(resumed.out).toContain("RESTART_ZERO_POST_ONE_CLAIM");
  },30000);
  it("refuses missing tenant scope",async()=>{
    expect((await sendGuardedBilling({...params,billingScope:undefined},"QA","reminder")).ok).toBe(false);
    expect(mocks.send).not.toHaveBeenCalled();
  });
});
