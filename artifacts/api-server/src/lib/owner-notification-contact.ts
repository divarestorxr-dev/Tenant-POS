import { createHmac, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { db } from "@workspace/db";
import { ownerNotificationContacts as contacts, tenantsTable, usersTable } from "@workspace/db/schema";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { ownerPrivateTransportAvailable, sendPrivateOwnerText } from "./owner-private-whatsapp";

const TTL = 5 * 60_000;
const WINDOW = 60 * 60_000;
const MAX_REQUESTS = 3;
const MAX_ATTEMPTS = 5;
const emptyChallenge = { pendingPhone: null, challengeId: null, challengeDigest: null, expiresAt: null, deliveryState: null, attempts: 0 };
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Contact = typeof contacts.$inferSelect;
type Outcome = { ok: true } | { ok: false; status: number; error: string };
const fail = (status: number, error: string): Outcome => ({ ok: false, status, error });

export function normalizeOwnerNotificationPhone(raw: string): string | null {
  if (!/^[+0-9() -]{8,25}$/.test(raw)) return null;
  let digits = raw.replace(/\D/g, "");
  if (digits.startsWith("0")) digits = "62" + digits.slice(1);
  return /^628\d{8,12}$/.test(digits) ? digits : null;
}

function secret(): string | null {
  const value = process.env.SESSION_SECRET?.trim() ?? "";
  return value.length >= 32 ? value : null;
}

export function ownerVerificationAvailable(): boolean {
  return process.env.OWNER_NOTIFICATION_VERIFICATION_ENABLED === "true" &&
    Boolean(secret()) && ownerPrivateTransportAvailable();
}
function digest(key: string, userId: string, phone: string, challenge: string, code: string): string {
  return createHmac("sha256", key).update(JSON.stringify(["owner-notification-v1", userId, phone, challenge, code])).digest("hex");
}
function matches(a: string, b: string): boolean {
  return /^[a-f0-9]{64}$/.test(a) && /^[a-f0-9]{64}$/.test(b) &&
    timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

// All tenant contacts, not merely the current invoice's tenant. Include tenant-login numbers
// and legacy formatting. Never use login contact fields to select notification recipients.
function canonicalPhone(column: typeof tenantsTable.phone | typeof usersTable.phoneNumber) {
  const digits = sql`regexp_replace(coalesce(${column}, ''), '[^0-9]', '', 'g')`;
  return sql`CASE WHEN ${digits} LIKE '0%' THEN '62' || substring(${digits} from 2) WHEN ${digits} LIKE '62%' THEN ${digits} ELSE '62' || ${digits} END`;
}
async function isTenantPhone(executor: Tx | typeof db, phone: string): Promise<boolean> {
  const [tenant] = await executor.select({id: tenantsTable.id}).from(tenantsTable)
    .where(sql`${canonicalPhone(tenantsTable.phone)} = ${phone}`).limit(1);
  if (tenant) return true;
  const [user] = await executor.select({id: usersTable.id}).from(usersTable)
    .where(and(eq(usersTable.role, "tenant_user"), sql`${canonicalPhone(usersTable.phoneNumber)} = ${phone}`)).limit(1);
  return Boolean(user);
}
async function isActiveOwner(executor: Tx | typeof db, userId: string): Promise<boolean> {
  const [owner] = await executor.select({id: usersTable.id}).from(usersTable)
    .where(and(eq(usersTable.id, userId), eq(usersTable.role, "owner"), eq(usersTable.status, "active"))).limit(1);
  return Boolean(owner);
}
async function lock(tx: Tx, userId: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('owner-notification-contact'), hashtext(${userId}))`);
}
async function getContact(executor: Tx | typeof db, userId: string): Promise<Contact | undefined> {
  const [row] = await executor.select().from(contacts).where(eq(contacts.userId, userId));
  return row;
}
export async function getOwnerNotificationContact(userId: string) {
  if (!await isActiveOwner(db, userId)) return null;
  const row = await getContact(db, userId);
  const pending = row?.deliveryState === "queued" && !!row.expiresAt &&
    row.expiresAt.getTime() > Date.now() && row.attempts < MAX_ATTEMPTS;
  return {
    verifiedPhone: row?.verifiedPhone ?? null,
    verifiedAt: row?.verifiedAt ?? null,
    pendingPhone: pending ? row?.pendingPhone : null,
    expiresAt: pending ? row?.expiresAt : null,
    available: ownerVerificationAvailable(),
  };
}

export async function requestOwnerContactVerification(userId: string, rawPhone: string): Promise<Outcome> {
  const phone = normalizeOwnerNotificationPhone(rawPhone);
  if (!phone) return fail(400, "Nomor WhatsApp Indonesia tidak valid.");
  const key = secret();
  if (!key || !ownerVerificationAvailable()) return fail(503, "Transport verifikasi belum tersedia. Tidak ada WhatsApp yang dikirim.");
  const challenge = randomUUID();
  const code = randomInt(0, 100_000_000).toString().padStart(8, "0");
  const now = new Date();
  const reserved = await db.transaction(async tx => {
    await lock(tx, userId);
    if (!await isActiveOwner(tx, userId)) return fail(403, "Hanya Owner aktif.");
    if (await isTenantPhone(tx, phone)) return fail(400, "Nomor terdaftar sebagai kontak tenant.");
    const row = await getContact(tx, userId);
    if (row?.verifiedPhone === phone && row.verifiedAt) return fail(409, "Nomor ini sudah terverifikasi.");
    if (row?.lastRequestedAt && now.getTime() - row.lastRequestedAt.getTime() < TTL)
      return fail(429, "Tunggu lima menit sebelum meminta kode baru.");
    const sameWindow = row?.windowStart && now.getTime() - row.windowStart.getTime() < WINDOW;
    const count = sameWindow ? row!.requestCount : 0;
    if (count >= MAX_REQUESTS) return fail(429, "Batas permintaan verifikasi per jam tercapai.");
    const patch = {
      pendingPhone: phone, challengeId: challenge, challengeDigest: digest(key,userId,phone,challenge,code),
      expiresAt: new Date(now.getTime()+TTL), deliveryState: "claimed", attempts: 0,
      lastRequestedAt: now, windowStart: sameWindow ? row!.windowStart : now, requestCount: count+1,
    };
    await tx.insert(contacts).values({userId,...patch}).onConflictDoUpdate({target:contacts.userId,set:patch});
    return {ok:true} as const;
  });
  if (!reserved.ok) return reserved;
  // Never return the code to the browser or log it. Same challenge has one stable send key.
  const sent = await sendPrivateOwnerText(phone,
    "Kode verifikasi kontak notifikasi Owner Tenant POS: " + code +
    ". Berlaku 5 menit. Bukan kode login. Jangan bagikan kepada siapa pun.", "owner-contact-" + challenge, "verification");
  const queued = sent.ok && sent.queued === true && !sent.skipped;
  await db.update(contacts).set(queued ? {deliveryState:"queued"} : {...emptyChallenge,deliveryState:"failed"})
    .where(and(eq(contacts.userId,userId),eq(contacts.challengeId,challenge)));
  return queued ? {ok:true} : fail(503,"Pengiriman kode tidak terkonfirmasi. Tidak akan dikirim ulang otomatis.");
}
export async function verifyOwnerContact(userId: string, code: string): Promise<Outcome> {
  const key = secret();
  if (!key || !ownerVerificationAvailable()) return fail(503,"Transport verifikasi belum tersedia.");
  if (!/^\d{8}$/.test(code)) return fail(400,"Kode verifikasi harus 8 digit.");
  return db.transaction(async tx => {
    await lock(tx,userId);
    if (!await isActiveOwner(tx,userId)) return fail(403,"Hanya Owner aktif.");
    const row = await getContact(tx,userId);
    if (!row?.pendingPhone || !row.challengeId || !row.challengeDigest || row.deliveryState !== "queued" ||
        !row.expiresAt || row.expiresAt.getTime() <= Date.now() || row.attempts >= MAX_ATTEMPTS)
      return fail(409,"Kode tidak aktif atau sudah kedaluwarsa.");
    if (!matches(row.challengeDigest,digest(key,userId,row.pendingPhone,row.challengeId,code))) {
      const attempts = row.attempts + 1;
      await tx.update(contacts).set(attempts >= MAX_ATTEMPTS ? {...emptyChallenge,attempts} : {attempts})
        .where(eq(contacts.userId,userId));
      return fail(400,"Kode verifikasi salah.");
    }
    if (await isTenantPhone(tx,row.pendingPhone)) {
      await tx.update(contacts).set(emptyChallenge).where(eq(contacts.userId,userId));
      return fail(400,"Nomor terdaftar sebagai kontak tenant.");
    }
    await tx.update(contacts).set({...emptyChallenge,verifiedPhone:row.pendingPhone,verifiedAt:new Date()})
      .where(eq(contacts.userId,userId));
    return {ok:true};
  });
}
export async function revokeOwnerContact(userId: string): Promise<Outcome> {
  return db.transaction(async tx => {
    await lock(tx,userId);
    if (!await isActiveOwner(tx,userId)) return fail(403,"Hanya Owner aktif.");
    await tx.update(contacts).set({...emptyChallenge,verifiedPhone:null,verifiedAt:null}).where(eq(contacts.userId,userId));
    return {ok:true};
  });
}
export async function verifiedOwnerNotificationPhones(): Promise<string[]> {
  const rows = await db.select({phone:contacts.verifiedPhone}).from(contacts)
    .innerJoin(usersTable,eq(usersTable.id,contacts.userId))
    .where(and(eq(usersTable.role,"owner"),eq(usersTable.status,"active"),isNotNull(contacts.verifiedPhone),isNotNull(contacts.verifiedAt)));
  const result = new Set<string>();
  for (const row of rows) {
    const phone = row.phone && normalizeOwnerNotificationPhone(row.phone);
    if (phone && !await isTenantPhone(db,phone)) result.add(phone);
  }
  return [...result];
}
