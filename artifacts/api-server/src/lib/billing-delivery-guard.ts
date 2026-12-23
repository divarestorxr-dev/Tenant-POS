import { db } from "@workspace/db";
import { usersTable, waLogsTable } from "@workspace/db/schema";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { getTenantPosMessageStatus, normalizeWhatsappDestination, sendGatewayText, type GatewaySendResult } from "./whatsapp-gateway-client";
import { detectUndeliveredBilling } from "./billing-delivery-policy";

export type BillingScope = { tenantId: number; siteId?: number | null; invoiceId?: number | null };
type BillingParams = { billingScope?: BillingScope; phone: string; businessName: string; invoiceNumber: string };
const billingTypes = ["billing_delivery_guard", "invoice_scheduler", "due_reminder", "overdue_reminder"];
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const key = (value: string) => "tenant-billing-" + digest(value);
const gatewayId = (v: string | null) => v?.match(/^gateway:([0-9a-f-]{16,64})$/i)?.[1] ?? null;

/** Same scoped recipient, fresh gateway receipt evidence and stable idempotency keys.
 * The logged alert is a durable manual-review hold; only a verified later receipt
 * for the same recipient clears it. Never probe by sending additional messages. */
export async function sendGuardedBilling(params: BillingParams, message: string, kind: string): Promise<GatewaySendResult> {
  const scope = params.billingScope;
  if (!scope || !Number.isInteger(scope.tenantId) || scope.tenantId <= 0) {
    return { ok: false, error: "Billing WA: tenant scope missing" };
  }
  const phone = normalizeWhatsappDestination(params.phone);
  if (!/^62\d{8,15}$/.test(phone)) return { ok: false, error: "Billing WA: invalid recipient" };
  const rows = await db.select().from(waLogsTable).where(and(
    eq(waLogsTable.tenantId, scope.tenantId),
    scope.siteId == null ? undefined : eq(waLogsTable.siteId, scope.siteId),
    inArray(waLogsTable.messageType, [...billingTypes, "billing_delivery_hold"]),
  )).orderBy(desc(waLogsTable.id)).limit(100);
  const same = rows.filter(row => normalizeWhatsappDestination(row.phone) === phone);
  const [hold] = await db.select().from(waLogsTable).where(and(
    eq(waLogsTable.tenantId, scope.tenantId),
    scope.siteId == null ? undefined : eq(waLogsTable.siteId, scope.siteId),
    eq(waLogsTable.phone, phone), eq(waLogsTable.messageType, "billing_delivery_hold"),
    eq(waLogsTable.status, "suspected"),
  )).orderBy(desc(waLogsTable.id)).limit(1);
  const receipts = [];
  const ids = new Set<string>();
  const candidates: Array<{row: typeof rows[number]; id: string}> = [];
  for (const row of same) {
    if (!billingTypes.includes(row.messageType)) continue;
    const id = gatewayId(row.errorMessage);
    if (!id || ids.has(id)) continue;
    ids.add(id);
    candidates.push({row,id});
    if (ids.size >= 48) break;
  }
  // Bounded parallel reads; do not serially wait on dozens of receipt lookups.
  // An ambiguous recent receipt prevents a new suspicion rather than provoking a probe.
  for (let offset = 0; offset < candidates.length; offset += 4) {
    const batch = await Promise.all(candidates.slice(offset,offset+4).map(async ({row,id}) => {
      const status = ["delivered", "read"].includes(row.status) ? row.status : await getTenantPosMessageStatus(id);
      if (["sent","delivered","read","failed"].includes(status) && row.messageType === "billing_delivery_guard" && !(row.status === "read" || (row.status === "delivered" && status !== "read"))) {
        await db.update(waLogsTable).set({status}).where(and(eq(waLogsTable.id,row.id),eq(waLogsTable.status,row.status)));
      }
      return {id,status,createdAt:row.createdAt};
    }));
    receipts.push(...batch);
    if (batch.some(r => r.status === "delivered" || r.status === "read") || (!hold && batch.some(r => r.status !== "sent"))) break;
  }
  const origin = hold && receipts.find(r => "episode:" + r.id === hold.errorMessage);
  const recovered = hold && receipts.some(r => (r.status === "delivered" || r.status === "read") && r.createdAt >= (origin?.createdAt ?? hold.createdAt));
  // An old undelivered attempt may later receive delivery; this is also positive
  // recovery evidence if it was part of the hold's episode.
  const episodeRecovered = hold && receipts.some(r => (r.status === "delivered" || r.status === "read") && "episode:" + r.id === hold.errorMessage);
  const activeHold = hold && !recovered && !episodeRecovered;
  if (hold && !activeHold) await db.update(waLogsTable).set({status:"recovered"}).where(and(eq(waLogsTable.id,hold.id), eq(waLogsTable.status,"suspected")));
  const suspected = detectUndeliveredBilling(receipts);
  if (activeHold || suspected) {
    const episode = activeHold ? (hold.errorMessage ?? "").replace(/^episode:/, "") : suspected!.episode;
    if (!activeHold) {
      // Serialise only the durable alert claim, never hold a transaction across a gateway call.
      await db.transaction(async tx => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${scope.tenantId}::bigint)`);
        const prior = await tx.select({id: waLogsTable.id}).from(waLogsTable).where(and(
          eq(waLogsTable.tenantId, scope.tenantId), eq(waLogsTable.phone, phone),
          eq(waLogsTable.messageType, "billing_delivery_hold"), eq(waLogsTable.errorMessage, "episode:" + episode),
        )).limit(1);
        if (!prior.length) await tx.insert(waLogsTable).values({
          tenantId: scope.tenantId, siteId: scope.siteId ?? null, phone,
          messageType: "billing_delivery_hold", status: "suspected", errorMessage: "episode:" + episode, sentBy: "billing_guard",
        });
      });
    }
    // Only verified active Owner contacts, never a tenant or another destination.
    const owners = await db.select({ phone: usersTable.phoneNumber }).from(usersTable)
      .where(and(eq(usersTable.role,"owner"), eq(usersTable.status,"active"), sql`${usersTable.phoneVerifiedAt} IS NOT NULL`));
    const destinations = new Set(owners.map(o => o.phone ? normalizeWhatsappDestination(o.phone) : "").filter(p => p !== phone && /^62\d{8,15}$/.test(p)));
    // Existing approved admin group is the fallback when no Owner phone is verified.
    // Do not guess a number or use unverified account contact details.
    const configuredGroup = process.env.ADMIN_WA_GROUP?.trim() ?? "";
    if (destinations.size === 0 && /^[0-9]+(?:-[0-9]+)?@g\.us$/.test(configuredGroup)) destinations.add(configuredGroup);
    for (const ownerPhone of destinations) {
      const marker = key("owner|" + scope.tenantId + "|" + phone + "|" + episode + "|" + ownerPhone);
      const claim = await db.transaction(async tx => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${scope.tenantId}::bigint)`);
        const prior = await tx.select({id: waLogsTable.id}).from(waLogsTable).where(and(
          eq(waLogsTable.tenantId, scope.tenantId), eq(waLogsTable.messageType,"billing_owner_alert"),
          sql`(${waLogsTable.errorMessage} = ${marker} OR ${waLogsTable.errorMessage} LIKE ${marker + "|gateway:%"})`,
        )).limit(1);
        if (prior.length) return null;
        const [row] = await tx.insert(waLogsTable).values({
          tenantId: scope.tenantId, siteId: scope.siteId ?? null, phone: ownerPhone, messageType: "billing_owner_alert",
          status: "claimed", errorMessage: marker, sentBy: "billing_guard",
        }).returning({id:waLogsTable.id});
        return row;
      });
      if (!claim) continue;
      // An ambiguous submission must not be replayed. The dashboard hold remains visible.
      const alert = await sendGatewayText(ownerPhone, "Peringatan Tenant POS: indikasi WA penagihan belum diterima untuk " + params.businessName + ". Pengingat dijeda; periksa dashboard/riwayat dan tindak lanjuti melalui prosedur resmi. Pemblokiran belum terkonfirmasi.", marker);
      const alertId = alert.messageId && /^[0-9a-f-]{16,64}$/i.test(alert.messageId) ? alert.messageId : null;
      await db.update(waLogsTable).set({status:alert.skipped ? "skipped" : alert.ok ? "queued" : "uncertain",
        errorMessage: alertId ? marker + "|gateway:" + alertId : marker,
      }).where(eq(waLogsTable.id,claim.id));
    }
    return { ok: true, skipped: true, error: "Indikasi WA belum diterima; penagihan dijeda untuk review Owner" };
  }
  const day = new Date().toLocaleDateString("en-CA", {timeZone:"Asia/Jakarta"});
  // Stable per invoice/recipient/day, including manual and scheduled entry points.
  const idem = key([scope.tenantId, phone, params.invoiceNumber, kind, day].join("|"));
  const result = await sendGatewayText(phone, message, idem);
  const messageId = result.messageId ?? null;
  if (result.ok && !result.skipped && messageId && /^[0-9a-f-]{16,64}$/i.test(messageId)) {
    await db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${scope.tenantId}::bigint)`);
      const prior = await tx.select({id:waLogsTable.id}).from(waLogsTable).where(and(
        eq(waLogsTable.tenantId,scope.tenantId),eq(waLogsTable.phone,phone),
        eq(waLogsTable.messageType,"billing_delivery_guard"),eq(waLogsTable.errorMessage,"gateway:"+messageId),
      )).limit(1);
      if (!prior.length) await tx.insert(waLogsTable).values({
        tenantId: scope.tenantId, siteId: scope.siteId ?? null, invoiceId: scope.invoiceId ?? null,
        phone, messageType: "billing_delivery_guard", status: "queued", errorMessage: "gateway:" + messageId, sentBy: "billing_guard",
      });
    });
  }
  return result;
}
