// Invoked only by the parent integration test in its synthetic PostgreSQL lane.
import { db, pool } from "@workspace/db";
import { waLogsTable } from "@workspace/db/schema";
import { and, eq } from "drizzle-orm";
import { sendGuardedBilling } from "../../lib/billing-delivery-guard";

const mode = process.argv[2];
if (!["interrupt","resume"].includes(mode) || process.env.NODE_ENV !== "test" ||
    process.env.APP_ENV !== "development" || process.env.DISABLE_WHATSAPP_SEND !== "true" ||
    process.env.CST_WA_GATEWAY_URL !== "https://wa.example.test" ||
    process.env.CST_WA_GATEWAY_TOKEN !== "fixture-only") process.exit(91);
const tenantId=987654321;
const phone="6281111111111";
const p={billingScope:{tenantId,siteId:tenantId},phone,businessName:"Synthetic process QA",invoiceNumber:"QA-PROC"};
let count=0;
globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));
  if(u.origin!=="https://wa.example.test") process.exit(92);
  if(init?.method==="GET") return Response.json({status:"unknown"});
  if(init?.method!=="POST" || u.pathname!=="/v1/messages") process.exit(93);
  count++;
  if(mode==="resume") process.exit(94);
  const claims=await db.select().from(waLogsTable).where(and(eq(waLogsTable.tenantId,tenantId),eq(waLogsTable.messageType,"billing_send_claim")));
  if(claims.length!==1 || claims[0].status!=="claimed" || count!==1) process.exit(95);
  // Abrupt process termination precisely at the mocked provider boundary,
  // before any ACK/final claim update; no network request has been made.
  console.log("DURABLE_PRE_POST_CLAIM");
  process.exit(77);
};
try {
  const result=await sendGuardedBilling(p,"QA only","reminder");
  if(mode!=="resume" || !result.skipped || count!==0) process.exit(96);
  const claims=await db.select().from(waLogsTable).where(and(eq(waLogsTable.tenantId,tenantId),eq(waLogsTable.messageType,"billing_send_claim")));
  if(claims.length!==1 || claims[0].status!=="claimed") process.exit(97);
  console.log("RESTART_ZERO_POST_ONE_CLAIM");
} finally { await pool.end(); }
