import { db } from "@workspace/db";
import { scheduledAdminOutboxTable as outbox } from "@workspace/db/schema";
import { and, eq, isNull, lt, or, asc, sql } from "drizzle-orm";
import { notifyAdminGroup, type AdminGroupPaymentParams } from "./whatsapp";
import { isScheduledWaTime, jakartaDayKey } from "./scheduled-wa-time";
import { logger } from "./logger";

type BillingGroupEvent = AdminGroupPaymentParams & { invoiceId: number };
const leaseMs = 5 * 60_000;

// New events only. Never derive or replay historical notification logs.
export async function enqueueScheduledAdminGroup(event: BillingGroupEvent, tenantClaimAt: Date): Promise<void> {
  const groupJid = process.env.ADMIN_WA_GROUP?.trim();
  if (!groupJid) return; // Same existing no-recipient behavior.
  const key = `tenant-pos-admin:${event.invoiceId}:${event.eventType}:${jakartaDayKey(tenantClaimAt)}`;
  await db.insert(outbox).values({ key, invoiceId: event.invoiceId, groupJid, payload: event })
    .onConflictDoNothing({ target: outbox.key });
  await dispatchOne(key);
}

async function dispatchOne(key: string): Promise<void> {
  const now = new Date();
  if (!isScheduledWaTime(now)) return;
  const leaseUntil = new Date(now.getTime() + leaseMs);
  const [row] = await db.update(outbox).set({
    leaseUntil,
    messageAt: sql`coalesce(${outbox.messageAt}, ${now.toISOString()}::timestamptz)`,
  }).where(and(eq(outbox.key, key), isNull(outbox.acceptedAt),
    or(isNull(outbox.leaseUntil), lt(outbox.leaseUntil, now)))).returning();
  if (!row) return;
  const owned = and(eq(outbox.key, key), eq(outbox.leaseUntil, leaseUntil), isNull(outbox.acceptedAt));
  try {
    if (!isScheduledWaTime() || !row.payload || !row.messageAt) return;
    const result = await notifyAdminGroup(row.payload as BillingGroupEvent, {
      key,
      messageAt: row.messageAt,
      expectedGroupJid: row.groupJid,
      canDispatch: isScheduledWaTime,
    });
    if (!result.ok || result.skipped) logger.warn({ key }, "[scheduler] Admin event remains pending");
    if (result.ok && !result.skipped) {
      // Gateway's durable queued/duplicate response counts as accepted, not delivered.
      // Retain key tombstone; discard payload after acceptance.
      await db.update(outbox).set({ acceptedAt: new Date(), payload: null, leaseUntil: null }).where(owned);
    }
  } catch (err) {
    logger.error({ err, key }, "[scheduler] Admin outbox remains pending");
  } finally {
    // Only release our own lease. A restart/timeout uses the same gateway
    // idempotency key and fixed message timestamp, never resends the tenant.
    await db.update(outbox).set({ leaseUntil: null }).where(owned);
  }
}

export async function drainScheduledAdminGroups(): Promise<void> {
  if (!isScheduledWaTime()) return;
  const now = new Date();
  const pending = await db.select({ key: outbox.key }).from(outbox)
    .where(and(isNull(outbox.acceptedAt), or(isNull(outbox.leaseUntil), lt(outbox.leaseUntil, now))))
    .orderBy(asc(outbox.createdAt)).limit(100);
  for (const event of pending) {
    if (!isScheduledWaTime()) break;
    await dispatchOne(event.key);
  }
}
