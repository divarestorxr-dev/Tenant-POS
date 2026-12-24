import { createHmac, timingSafeEqual } from "node:crypto";

export const PRIVATE_RECEIPT_BUCKET = "tenant-receipt-pdfs-private";
const DEV_ORIGIN = "https://tenant-pos-dev.cstlogistic.co.id";
const ROUTE = "/api/storage/dev-private-receipt";
const TTL_SECONDS = 900;

export function assertPrivateReceiptObjectPath(value: string): void {
  if (!/^receipts\/[1-9][0-9]{0,15}\/[A-Z0-9-]{1,80}\.pdf$/.test(value))
    throw new Error("PRIVATE_RECEIPT_INVALID_PATH");
}

function signingKey(): Buffer {
  if (process.env.NODE_ENV === "production" || process.env.APP_ENV !== "development" ||
      process.env.TENANT_POS_STORAGE_DRIVER !== "local" ||
      process.env.TENANT_PRIVATE_RECEIPT_ENABLED !== "true" ||
      process.env.TENANT_PRIVATE_RECEIPT_BUCKET !== PRIVATE_RECEIPT_BUCKET ||
      process.env.TENANT_PRIVATE_RECEIPT_DEV_ORIGIN !== DEV_ORIGIN)
    throw new Error("PRIVATE_RECEIPT_DEV_SIGNING_DISABLED");
  const key = process.env.TENANT_PRIVATE_RECEIPT_DEV_SIGNING_KEY ?? "";
  if (!/^[a-fA-F0-9]{64}$/.test(key)) throw new Error("PRIVATE_RECEIPT_DEV_SIGNING_KEY_REQUIRED");
  return Buffer.from(key, "hex");
}

function mac(key: Buffer, objectPath: string, expires: number): Buffer {
  return createHmac("sha256", key).update(JSON.stringify(["tenant-pos-dev-receipt-v1", DEV_ORIGIN, PRIVATE_RECEIPT_BUCKET, objectPath, expires])).digest();
}

export function signDevPrivateReceipt(objectPath: string, now = Date.now()): string {
  assertPrivateReceiptObjectPath(objectPath);
  const key = signingKey();
  const expires = Math.floor(now / 1000) + TTL_SECONDS;
  const url = new URL(ROUTE, DEV_ORIGIN);
  url.searchParams.set("path", objectPath);
  url.searchParams.set("expires", String(expires));
  url.searchParams.set("sig", mac(key, objectPath, expires).toString("hex"));
  return url.toString();
}

export function verifyDevPrivateReceipt(objectPath: unknown, expiry: unknown, signature: unknown, now = Date.now()): string {
  const key = signingKey();
  if (typeof objectPath !== "string" || typeof expiry !== "string" || typeof signature !== "string" ||
      !/^[0-9]{1,12}$/.test(expiry) || !/^[a-f0-9]{64}$/.test(signature))
    throw new Error("PRIVATE_RECEIPT_LINK_INVALID");
  assertPrivateReceiptObjectPath(objectPath);
  const expires = Number(expiry);
  const current = Math.floor(now / 1000);
  if (!Number.isSafeInteger(expires) || expires <= current || expires > current + TTL_SECONDS ||
      !timingSafeEqual(Buffer.from(signature, "hex"), mac(key, objectPath, expires)))
    throw new Error("PRIVATE_RECEIPT_LINK_INVALID");
  return objectPath;
}
