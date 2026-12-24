import { db } from "@workspace/db";
import { waLogsTable } from "@workspace/db/schema";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { getTenantPosMessageStatus, isCstWaGatewayConfigured, normalizeWhatsappDestination, sendGatewayText, type GatewaySendResult } from "./whatsapp-gateway-client";
import { detectUndeliveredBilling } from "./billing-delivery-policy";
import { verifiedOwnerNotificationPhones } from "./owner-notification-contact";
import { ownerPrivateTransportAvailable, sendPrivateOwnerText } from "./owner-private-whatsapp";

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
  const undeliveredEvidence = detectUndeliveredBilling(receipts);
  if (activeHold || undeliveredEvidence) {
    const episode = activeHold ? (hold.errorMessage ?? "").replace(/^episode:/, "") : undeliveredEvidence!.episode;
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
    // Alert-only verified contacts, independent of login. Exclude all tenant contacts.
    const destinations = new Set((await verifiedOwnerNotificationPhones()).filter(p => p !== phone));
    // Existing approved admin group is the fallback when no Owner phone is verified.
    // Do not guess a number or use unverified account contact details.
    const configuredGroup = process.env.ADMIN_WA_GROUP?.trim() ?? "";
    if (destinations.size === 0 && /^[0-9]+(?:-[0-9]+)?@g\.us$/.test(configuredGroup)) destinations.add(configuredGroup);
    for (const ownerPhone of destinations) {
      const isGroup = ownerPhone.endsWith("@g.us");
      // Do not consume a direct alert claim when the reviewed private transport is absent.
      if (!isGroup && !ownerPrivateTransportAvailable()) continue;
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
      const alertText = "Peringatan Tenant POS: indikasi WA penagihan belum diterima untuk " + params.businessName + ". Pengingat dijeda; periksa dashboard/riwayat dan tindak lanjuti melalui prosedur resmi. Pemblokiran belum terkonfirmasi.";
      const alert = isGroup ? await sendGatewayText(ownerPhone, alertText, marker)
        : await sendPrivateOwnerText(ownerPhone, alertText, marker, "alert");
      const alertId = alert.messageId && /^[0-9a-f-]{16,64}$/i.test(alert.messageId) ? alert.messageId : null;
      await db.update(waLogsTable).set({status:alert.skipped ? "skipped" : alert.ok ? "queued" : "uncertain",
        errorMessage: alertId ? marker + "|gateway:" + alertId : marker,
      }).where(eq(waLogsTable.id,claim.id));
    }
    return { ok: true, skipped: true, error: "Belum ada bukti penerimaan WA; status pemblokiran belum terkonfirmasi. Penagihan dijeda untuk review Owner" };
  }
  // Keep the existing key exactly stable across rollout (including site behavior).
  // Different invoice numbers or billing kinds are distinct business messages.
  const day = new Date().toLocaleDateString("en-CA", {timeZone:"Asia/Jakarta"});
  const idem = key([scope.tenantId, phone, params.invoiceNumber, kind, day].join("|"));
  const claimPrefix = "billing-claim-v1:" + digest([scope.tenantId,phone,params.invoiceNumber,kind].join("|")) + ":";
  const marker = claimPrefix + idem;
  if (!isCstWaGatewayConfigured()) return {ok:true,skipped:true,error:"Transport WA tidak tersedia"};
  const sameDay = sql`(${waLogsTable.errorMessage} = ${marker} OR ${waLogsTable.errorMessage} LIKE ${marker+"|gateway:%"})`;
  const unresolved = and(eq(waLogsTable.tenantId,scope.tenantId),eq(waLogsTable.phone,phone),
    eq(waLogsTable.messageType,"billing_send_claim"),sql`${waLogsTable.errorMessage} LIKE ${claimPrefix+"%"}`,
    inArray(waLogsTable.status,["claimed","queued","uncertain"]));
  const skip = (reason:string): GatewaySendResult => ({ok:true,skipped:true,error:reason});
  // Fast path avoids dispatching even a second POST for a same-day request.
  if ((await db.select({id:waLogsTable.id}).from(waLogsTable).where(and(
    eq(waLogsTable.tenantId,scope.tenantId),eq(waLogsTable.messageType,"billing_send_claim"),sameDay,
  )).limit(1)).length) return skip("WA penagihan sudah diklaim hari ini");

  // Previous-day ambiguous attempts must not be retried under a fresh key.
  // A persisted positive receipt can release that guard, never failed/unknown.
  // No known ID means manual reconciliation (e.g. crash between POST and ACK).
  const older = await db.select().from(waLogsTable).where(unresolved).orderBy(desc(waLogsTable.id)).limit(12);
  for (const prior of older) {
    const messageId = prior.errorMessage?.match(/\|gateway:([0-9a-f-]{16,64})$/i)?.[1];
    if (!messageId) continue;
    const status = await getTenantPosMessageStatus(messageId);
    if (["sent","delivered","read"].includes(status)) {
      await db.update(waLogsTable).set({status}).where(and(eq(waLogsTable.id,prior.id),eq(waLogsTable.status,prior.status)));
    }
  }
  // Linearization point: new holds and send reservations share tenant advisory lock.
  // A pre-existing in-flight attempt is not cancellable, but all later claims stop.
  // Persist before network I/O. Never hold a DB transaction across gateway calls.
  const claim = await db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${scope.tenantId}::bigint)`);
    const held = await tx.select({id:waLogsTable.id}).from(waLogsTable).where(and(
      eq(waLogsTable.tenantId,scope.tenantId),scope.siteId == null ? undefined : eq(waLogsTable.siteId,scope.siteId),
      eq(waLogsTable.phone,phone),eq(waLogsTable.messageType,"billing_delivery_hold"),eq(waLogsTable.status,"suspected"),
    )).limit(1);
    if (held.length) return {reason:"Belum ada bukti penerimaan WA; status pemblokiran belum terkonfirmasi. Penagihan dijeda untuk review Owner"} as const;
    const duplicate = await tx.select({id:waLogsTable.id}).from(waLogsTable).where(and(
      eq(waLogsTable.tenantId,scope.tenantId),eq(waLogsTable.messageType,"billing_send_claim"),sameDay,
    )).limit(1);
    if (duplicate.length) return {reason:"WA penagihan sudah diklaim hari ini"} as const;
    const pending = await tx.select({id:waLogsTable.id}).from(waLogsTable).where(unresolved).limit(1);
    if (pending.length) return {reason:"Status pengiriman WA sebelumnya belum terkonfirmasi; review diperlukan"} as const;
    const [row] = await tx.insert(waLogsTable).values({
      tenantId:scope.tenantId,siteId:scope.siteId??null,invoiceId:scope.invoiceId??null,phone,
      messageType:"billing_send_claim",status:"claimed",errorMessage:marker,sentBy:"billing_guard",
    }).returning({id:waLogsTable.id});
    return {id:row.id} as const;
  });
  if ("reason" in claim) return skip(claim.reason!);

  let result: GatewaySendResult;
  try { result = await sendGatewayText(phone,message,idem); }
  catch { result = {ok:false,error:"Pengiriman WA tidak terkonfirmasi"}; }
  const responseId = typeof (result.response as {messageId?:unknown}|undefined)?.messageId === "string"
    ? (result.response as {messageId:string}).messageId : null;
  const candidateId = result.messageId ?? responseId;
  const messageId = candidateId && /^[0-9a-f-]{16,64}$/i.test(candidateId) ? candidateId : null;
  const accepted = result.ok && result.queued === true && !result.skipped && messageId !== null;
  // If this transaction fails after POST, the still-durable claimed row blocks replay.
  await db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${scope.tenantId}::bigint)`);
    await tx.update(waLogsTable).set({
      status:accepted?"queued":"uncertain",errorMessage:messageId?marker+"|gateway:"+messageId:marker,
    }).where(and(eq(waLogsTable.id,claim.id),eq(waLogsTable.status,"claimed")));
    if (accepted) {
      const prior = await tx.select({id:waLogsTable.id}).from(waLogsTable).where(and(
        eq(waLogsTable.tenantId,scope.tenantId),eq(waLogsTable.phone,phone),
        eq(waLogsTable.messageType,"billing_delivery_guard"),eq(waLogsTable.errorMessage,"gateway:"+messageId),
      )).limit(1);
      if (!prior.length) await tx.insert(waLogsTable).values({
        tenantId:scope.tenantId,siteId:scope.siteId??null,invoiceId:scope.invoiceId??null,
        phone,messageType:"billing_delivery_guard",status:"queued",errorMessage:"gateway:"+messageId,sentBy:"billing_guard",
      });
    }
  });
  if (!accepted) return {ok:false,error:"Pengiriman WA tidak terkonfirmasi; tidak dikirim ulang otomatis"};
  // A gateway duplicate can occur on deployment when the previous version already
  // used the stable key. Do not let callers count it or copy it to an admin group again.
  if (result.duplicate) return skip("WA penagihan sudah terdaftar di Gateway");
  return result;
}
