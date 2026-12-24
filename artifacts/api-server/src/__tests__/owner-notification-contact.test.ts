import {beforeEach,afterEach,describe,it,expect,vi} from "vitest";
import express from "express";
import request from "supertest";
import {db} from "@workspace/db";
import {usersTable,tenantsTable,ownerNotificationContacts as contacts,waLogsTable} from "@workspace/db/schema";
import {and,eq,inArray} from "drizzle-orm";
import router from "../routes/owner-notification-contact";
import {verifiedOwnerNotificationPhones} from "../lib/owner-notification-contact";
import {sendGuardedBilling} from "../lib/billing-delivery-guard";
import {getDefaultSiteId,getDefaultSiteCompanyId} from "./helpers/factory";
import {lockOwnerContactFixtures} from "./helpers/owner-contact-fixture-lock";

vi.mock("../lib/audit",()=>({logAudit:vi.fn(async()=>{})}));
const owner="owner-contact-qa-primary",other="owner-contact-qa-other",admin="owner-contact-qa-admin",tenantUser="owner-contact-qa-tenant";
const ids=[owner,other,admin,tenantUser];
const contactPhone="6288999000011", tenantPhone="6288999000022", loginPhone="6288999000033", nextPhone="6288999000044";
const tenantId=987654319;
const path="/settings/owner-notification-contact";
const guid=(n:number)=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const app=express();app.use(express.json());
// Test-only authenticated identity boundary, never mounted in the deployed app.
app.use((req,_res,next)=>{
  const user=req.get("x-fixture-user"); (req as any).isAuthenticated=()=>Boolean(user);
  if(user)(req as any).user={dbId:user,role:user===admin?"admin":user===tenantUser?"tenant_user":"owner"};
  next();
});
app.use(router);
type Post={to:string,text:string,key:string|null};
let posts:Post[]=[];
let failTransport=false;
let validCapability=true;
let getCapabilityCount=0;
const start=(phone=contactPhone,user=owner)=>request(app).post(path+"/request").set("x-fixture-user",user).send({phone});
const verify=(code:string,user=owner)=>request(app).post(path+"/verify").set("x-fixture-user",user).send({code});
const codeFromGateway=()=>posts.at(-1)!.text.match(/\b\d{8}\b/)![0];
async function clean(){
  await db.delete(waLogsTable).where(eq(waLogsTable.tenantId,tenantId));
  await db.delete(contacts).where(inArray(contacts.userId,ids));
  await db.delete(usersTable).where(inArray(usersTable.id,ids));
  await db.delete(tenantsTable).where(eq(tenantsTable.businessName,"owner-contact-qa-tenant-business"));
}
let unlock:undefined|(()=>Promise<void>);
beforeEach(async()=>{
  unlock=await lockOwnerContactFixtures();
  await clean();
  posts=[];failTransport=false;validCapability=true;getCapabilityCount=0;
  vi.stubEnv("NODE_ENV","test");vi.stubEnv("APP_ENV","development");
  vi.stubEnv("DISABLE_WHATSAPP_SEND","true");vi.stubEnv("CST_WA_GATEWAY_URL","https://wa.example.test");
  vi.stubEnv("CST_WA_GATEWAY_TOKEN","fixture-only");
  vi.stubEnv("CST_WA_OWNER_PRIVATE_TRANSPORT_ENABLED","true");
  vi.stubEnv("CST_WA_OWNER_PRIVATE_URL","https://wa.example.test");
  vi.stubEnv("CST_WA_OWNER_PRIVATE_TOKEN","fixture-private-only");
  vi.stubEnv("CST_WA_OWNER_PRIVATE_DEVICE_ID","owner-fixture");vi.stubEnv("OWNER_NOTIFICATION_VERIFICATION_ENABLED","true");
  vi.stubEnv("SESSION_SECRET","fixture-only-session-secret-32-characters");vi.stubEnv("ADMIN_WA_GROUP","");
  vi.stubGlobal("fetch",vi.fn(async(input:string|URL|Request,opts?:RequestInit)=>{
    const u=new URL(String(input));expect(u.origin).toBe("https://wa.example.test");
    if(opts?.method==="GET" && u.pathname==="/v1/owner-private/capabilities"){
      getCapabilityCount++;
      expect(new Headers(opts?.headers).get("Authorization")).toBe("Bearer fixture-private-only");
      return Response.json({contract:"owner-private-v1",groupCopy:!validCapability,verificationRedacted:true,deviceId:"owner-fixture",directOnly:true});
    }
    if(opts?.method==="GET")return Response.json({status:"sent"});
    expect(u.pathname).toBe("/v1/owner-private/messages");expect(opts?.method).toBe("POST");
    expect(new Headers(opts?.headers).get("Authorization")).toBe("Bearer fixture-private-only");
    expect(opts?.redirect).toBe("error");
    const data=JSON.parse(String(opts?.body));posts.push({to:data.to,text:data.text,key:new Headers(opts?.headers).get("Idempotency-Key")});
    if(failTransport)return Response.json({error:data.text},{status:502});
    return Response.json({status:"queued",messageId:guid(90+posts.length),contract:"owner-private-v1",groupCopy:false});
  }));
  await db.insert(usersTable).values([
    {id:owner,name:"QA Owner",role:"owner",status:"active",phoneNumber:loginPhone,phoneVerifiedAt:new Date()},
    {id:other,name:"QA Owner 2",role:"owner",status:"active"},
    {id:admin,name:"QA Admin",role:"admin",status:"active"},
    {id:tenantUser,name:"QA Tenant",role:"tenant_user",status:"active",phoneNumber:"0"+tenantPhone.slice(2)},
  ]);
  await db.insert(tenantsTable).values({siteId:await getDefaultSiteId(),companyId:await getDefaultSiteCompanyId(),businessName:"owner-contact-qa-tenant-business",ownerName:"QA",phone:"0"+"6288999000055".slice(2),status:"active"});
});
afterEach(async()=>{
  try {vi.unstubAllGlobals();vi.unstubAllEnvs();await clean();}
  finally {const release=unlock;unlock=undefined;await release?.();}
});
describe("Owner alert-only contact verification (real route/adapter, mocked transport)",()=>{
  it("denies anonymous, non-Owner, stale Owner role and cross-site requests",async()=>{
    expect((await request(app).get(path)).status).toBe(401);
    expect((await start(contactPhone,admin)).status).toBe(403);
    expect((await start(contactPhone,tenantUser)).status).toBe(403);
    expect((await request(app).post(path+"/request").set("x-fixture-user",owner).set("Origin","https://foreign.example").send({phone:contactPhone})).status).toBe(403);
    await db.update(usersTable).set({role:"admin"}).where(eq(usersTable.id,owner));
    expect((await start()).status).toBe(403);expect(posts).toHaveLength(0);
  });
  it("blocks tenant phone in both tenant user and business registries",async()=>{
    expect((await start(tenantPhone)).status).toBe(400);
    expect((await start("6288999000055")).status).toBe(400);
    expect(posts).toHaveLength(0);
  });
  it("fails closed without authorized verification transport",async()=>{
    vi.stubEnv("OWNER_NOTIFICATION_VERIFICATION_ENABLED","false");
    expect((await start()).status).toBe(503);
    expect(posts).toHaveLength(0);
    expect(await db.select().from(contacts).where(eq(contacts.userId,owner))).toHaveLength(0);
  });
  it("refuses shared credential, non-private transport and unattested group-copy policy before code POST",async()=>{
    vi.stubEnv("CST_WA_OWNER_PRIVATE_TOKEN","fixture-only");
    expect((await start()).status).toBe(503);expect(posts).toHaveLength(0);expect(getCapabilityCount).toBe(0);
    vi.stubEnv("CST_WA_OWNER_PRIVATE_TOKEN","fixture-private-only");
    vi.stubEnv("CST_WA_OWNER_PRIVATE_URL","https://wa.example.test/v1/messages");
    expect((await start()).status).toBe(503);expect(posts).toHaveLength(0);
    vi.stubEnv("CST_WA_OWNER_PRIVATE_URL","https://wa.example.test");
    validCapability=false;
    expect((await start()).status).toBe(503);expect(posts).toHaveLength(0);expect(getCapabilityCount).toBe(1);
    const [row]=await db.select().from(contacts).where(eq(contacts.userId,owner));
    expect(row.challengeDigest).toBeNull();expect(row.verifiedPhone).toBeNull();
  });
  it("creates only one challenge, keeps code out of API, verifies only same Owner once, leaves login intact",async()=>{
    const results=await Promise.all([start(),start(),start()]);
    expect(results.map(x=>x.status).sort()).toEqual([200,429,429]);
    expect(results.find(x=>x.status===200)!.body).toEqual({ok:true});
    expect(posts).toHaveLength(1); expect(posts[0].to).toBe(contactPhone);
    const code=codeFromGateway();
    const state=await request(app).get(path).set("x-fixture-user",owner);
    expect(state.body.pendingPhone).toBe(contactPhone);expect(JSON.stringify(state.body)).not.toContain(code);
    expect(state.body.challengeDigest).toBeUndefined();expect(state.body.verifiedPhone).toBeNull();
    expect(await verifiedOwnerNotificationPhones()).not.toContain(loginPhone);
    expect((await verify(code,other)).status).toBe(409);
    expect((await verify(code)).status).toBe(200);
    expect((await verify(code)).status).toBe(409);
    expect(await verifiedOwnerNotificationPhones()).toContain(contactPhone);
    const [login]=await db.select().from(usersTable).where(eq(usersTable.id,owner));
    expect(login.phoneNumber).toBe(loginPhone);
    const [row]=await db.select().from(contacts).where(eq(contacts.userId,owner));
    expect(row.challengeDigest).toBeNull();expect(row.verifiedAt).not.toBeNull();
  });
  it("locks five wrong codes, expires challenges, and keeps old contact on failed replacement",async()=>{
    expect((await start()).status).toBe(200);
    const correct=codeFromGateway(),wrong=correct==="00000000"?"11111111":"00000000";
    for(let i=0;i<5;i++)expect((await verify(wrong)).status).toBe(400);
    expect((await verify(correct)).status).toBe(409);
    await db.update(contacts).set({lastRequestedAt:new Date(Date.now()-360000)}).where(eq(contacts.userId,owner));
    expect((await start()).status).toBe(200);
    const second=codeFromGateway();
    await db.update(contacts).set({expiresAt:new Date(Date.now()-1000)}).where(eq(contacts.userId,owner));
    expect((await verify(second)).status).toBe(409);
    await db.update(contacts).set({lastRequestedAt:new Date(Date.now()-360000),verifiedPhone:contactPhone,verifiedAt:new Date()}).where(eq(contacts.userId,owner));
    failTransport=true;
    const result=await start(nextPhone);expect(result.status).toBe(503);
    expect(result.body.error).not.toContain(codeFromGateway());
    expect(await verifiedOwnerNotificationPhones()).toContain(contactPhone);
    expect(await verifiedOwnerNotificationPhones()).not.toContain(nextPhone);
    expect((await start(nextPhone)).status).toBe(429);
  });
  it("verified contact receives exactly one alert on repeated billing, no tenant POST; revoke removes destination",async()=>{
    expect((await start()).status).toBe(200);
    expect((await verify(codeFromGateway())).status).toBe(200);
    posts=[];
    for(const [n,h] of [[1,90],[2,60],[3,30]])await db.insert(waLogsTable).values({tenantId,siteId:tenantId,phone:tenantPhone,messageType:"billing_delivery_guard",status:"queued",errorMessage:"gateway:"+guid(n),createdAt:new Date(Date.now()-h*3600000)});
    const p={billingScope:{tenantId,siteId:tenantId},phone:tenantPhone,businessName:"Synthetic QA",invoiceNumber:"QA-OWNER"};
    const attempts=await Promise.all(Array.from({length:3},()=>sendGuardedBilling(p,"QA billing","reminder")));
    expect(attempts.every(x=>x.skipped)).toBe(true);
    expect((await sendGuardedBilling(p,"QA billing","reminder")).skipped).toBe(true);
    expect(posts.map(p=>p.to)).toEqual([contactPhone]);expect(posts[0].key).toMatch(/^tenant-billing-/);
    expect(posts.filter(x=>x.to===tenantPhone)).toHaveLength(0);
    const alerts=await db.select().from(waLogsTable).where(and(eq(waLogsTable.tenantId,tenantId),eq(waLogsTable.messageType,"billing_owner_alert")));
    expect(alerts).toHaveLength(1);
    expect((await request(app).delete(path).set("x-fixture-user",owner)).status).toBe(200);
    expect(await verifiedOwnerNotificationPhones()).not.toContain(contactPhone);
    expect((await sendGuardedBilling(p,"QA billing","reminder")).skipped).toBe(true);expect(posts).toHaveLength(1);
  });
  it("alerts each of two active verified recipients once, no tenant POST under concurrent attempts",async()=>{
    await db.insert(contacts).values([{userId:owner,verifiedPhone:contactPhone,verifiedAt:new Date()},
      {userId:other,verifiedPhone:nextPhone,verifiedAt:new Date()}]);
    for(const [n,h] of [[1,90],[2,60],[3,30]])await db.insert(waLogsTable).values({
      tenantId,siteId:tenantId,phone:tenantPhone,messageType:"billing_delivery_guard",status:"queued",errorMessage:"gateway:"+guid(n),createdAt:new Date(Date.now()-h*3600000)});
    const p={billingScope:{tenantId,siteId:tenantId},phone:tenantPhone,businessName:"Synthetic QA",invoiceNumber:"QA-OWNER-MULTI"};
    const a=await Promise.all(Array.from({length:8},()=>sendGuardedBilling(p,"QA billing","reminder")));
    expect(a.every(x=>x.skipped)).toBe(true);
    expect(posts.map(x=>x.to).sort()).toEqual([contactPhone,nextPhone].sort());
    expect(new Set(posts.map(x=>x.key)).size).toBe(2);
  });
  it("mounts the actual API behind a real synthetic Owner session and keeps login number unchanged",async()=>{
    const {default:actualApp}=await import("../app");
    const apiPath="/api"+path;
    expect((await request(actualApp as any).get(apiPath)).status).toBe(401);
    const agent=request.agent(actualApp as any);
    const login=await agent.post("/api/auth/dev-login").send({phoneNumber:loginPhone,role:"owner"});
    expect(login.status).toBe(200);expect(login.body.dbId).toBe(owner);
    expect((await agent.get(apiPath)).status).toBe(200);
    const ask=await agent.post(apiPath+"/request").send({phone:contactPhone});
    expect(ask.status).toBe(200);expect(ask.body).toEqual({ok:true});
    expect((await agent.post(apiPath+"/verify").send({code:codeFromGateway()})).status).toBe(200);
    expect((await agent.get(apiPath)).body.verifiedPhone).toBe(contactPhone);
    const me=await agent.get("/api/auth/me");expect(me.status).toBe(200);expect(me.body.phoneNumber).toBe(loginPhone);
    expect((await agent.delete(apiPath)).status).toBe(200);
    await agent.post("/api/auth/logout");
  });
  it("excludes a verified contact later registered as a tenant",async()=>{
    expect((await start()).status).toBe(200);expect((await verify(codeFromGateway())).status).toBe(200);
    await db.update(usersTable).set({phoneNumber:contactPhone}).where(eq(usersTable.id,tenantUser));
    expect(await verifiedOwnerNotificationPhones()).not.toContain(contactPhone);
  });
});
