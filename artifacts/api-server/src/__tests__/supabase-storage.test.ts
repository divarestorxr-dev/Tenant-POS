import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, lstat, symlink, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";

let root = "";
let storage: typeof import("../lib/supabase-storage");

async function loadStorage() {
  vi.resetModules();
  storage = await import("../lib/supabase-storage");
  return storage;
}

describe("Tenant POS DEV local storage driver", () => {
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "tenant-pos-local-storage-"));
    process.env.NODE_ENV = "test";
    process.env.APP_ENV = "development";
    process.env.TENANT_POS_STORAGE_DRIVER = "local";
    process.env.TENANT_POS_LOCAL_STORAGE_ROOT = root;
    delete process.env.SUPABASE_URL_DEV;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY_DEV;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    delete process.env.TENANT_POS_STORAGE_DRIVER;
    delete process.env.TENANT_POS_LOCAL_STORAGE_ROOT;
    delete process.env.APP_ENV;
    process.env.NODE_ENV = "test";
    vi.resetModules();
  });

  it("stores private payment proofs with restrictive permissions and authenticated-download semantics", async () => {
    const s = await loadStorage();
    const ref = await s.uploadToStorage("payment-proofs", "proof-001.pdf", Buffer.from("%PDF-qa"), "application/pdf", false);
    expect(ref).toBe("payment-proofs/proof-001.pdf");
    const object = await s.downloadFromStorage("payment-proofs", "proof-001.pdf");
    expect(object.buffer.toString()).toBe("%PDF-qa");
    expect(object.contentType).toBe("application/pdf");
    await expect(s.downloadPublicFromStorage("payment-proofs", "proof-001.pdf")).rejects.toThrow("STORAGE_BUCKET_PRIVACY_MISMATCH");
    const bucketStat = await lstat(path.join(root, "payment-proofs"));
    const fileStat = await lstat(path.join(root, "payment-proofs", "proof-001.pdf"));
    const metaStat = await lstat(path.join(root, "payment-proofs", "proof-001.pdf.meta.json"));
    expect(bucketStat.mode & 0o777).toBe(0o700);
    expect(fileStat.mode & 0o777).toBe(0o600);
    expect(metaStat.mode & 0o777).toBe(0o600);
  });

  it("serves public objects only through the same-origin public-storage route", async () => {
    const s = await loadStorage();
    const url = await s.uploadToStorage("tenant-logos", "logo-001.png", Buffer.from("PNG-QA"), "image/png", true, { compressImage: false });
    expect(url).toBe("/api/storage/public/tenant-logos?path=logo-001.png");
    const file = await s.downloadPublicFromStorage("tenant-logos", "logo-001.png");
    expect(file.buffer.toString()).toBe("PNG-QA");
    expect(file.contentType).toBe("image/png");
  });

  it("serves public bucket objects over the same-origin route without exposing private buckets", async () => {
    const s = await loadStorage();
    await s.uploadToStorage("tenant-logos", "logo-route.png", Buffer.from("PNG-ROUTE"), "image/png", true, { compressImage: false });
    await s.uploadToStorage("payment-proofs", "proof-route.pdf", Buffer.from("PDF-PRIVATE"), "application/pdf", false);
    const { default: storagePublicRouter } = await import("../routes/storage-public");
    const app = express();
    app.use("/api", storagePublicRouter);

    const publicResponse = await request(app)
      .get("/api/storage/public/tenant-logos")
      .query({ path: "logo-route.png" });
    expect(publicResponse.status).toBe(200);
    expect(publicResponse.headers["content-type"]).toContain("image/png");
    expect(Buffer.from(publicResponse.body).toString()).toBe("PNG-ROUTE");

    const privateResponse = await request(app)
      .get("/api/storage/public/payment-proofs")
      .query({ path: "proof-route.pdf" });
    expect(privateResponse.status).toBe(404);
  });

  it("rejects path traversal and symlinked directories", async () => {
    const s = await loadStorage();
    await expect(s.uploadToStorage("payment-proofs", "../escape.pdf", Buffer.from("x"), "application/pdf", false))
      .rejects.toThrow("STORAGE_OBJECT_PATH_INVALID");
    await s.uploadToStorage("payment-proofs", "first.pdf", Buffer.from("x"), "application/pdf", false);
    const outside = await mkdtemp(path.join(os.tmpdir(), "tenant-pos-outside-"));
    try {
      await symlink(outside, path.join(root, "payment-proofs", "linked"));
      await expect(s.uploadToStorage("payment-proofs", "linked/escape.pdf", Buffer.from("x"), "application/pdf", false))
        .rejects.toThrow("STORAGE_DIRECTORY_SYMLINK_REFUSED");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("refuses to read an object whose filesystem permissions are broader than private", async () => {
    const s = await loadStorage();
    await s.uploadToStorage("payment-proofs", "mode-check.pdf", Buffer.from("PDF"), "application/pdf", false);
    const objectPath = path.join(root, "payment-proofs", "mode-check.pdf");
    const { chmod } = await import("node:fs/promises");
    await chmod(objectPath, 0o644);
    await expect(s.downloadFromStorage("payment-proofs", "mode-check.pdf")).rejects.toThrow("STORAGE_OBJECT_PERMISSION_INVALID");
  });

  it("creates nested buckets safely under concurrent first uploads", async () => {
    const s = await loadStorage();
    const uploads = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      s.uploadToStorage("concurrent-proofs", `nested/proof-${index}.pdf`, Buffer.from(`PDF-${index}`), "application/pdf", false, { compressImage: false })
    ));
    expect(uploads).toHaveLength(8);
    const downloads = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      s.downloadFromStorage("concurrent-proofs", `nested/proof-${index}.pdf`)
    ));
    expect(downloads.map((item) => item.buffer.toString()).sort()).toEqual(
      Array.from({ length: 8 }, (_, index) => `PDF-${index}`).sort(),
    );
  });

  it("enforces the 10 MiB Supabase-compatible per-object limit", async () => {
    const s = await loadStorage();
    const oversized = Buffer.alloc(10 * 1024 * 1024 + 1, 0x41);
    await expect(s.uploadToStorage("payment-proofs", "oversized.pdf", oversized, "application/pdf", false, { compressImage: false }))
      .rejects.toThrow("STORAGE_FILE_TOO_LARGE");
  });

  it("refuses to change a bucket from private to public", async () => {
    const s = await loadStorage();
    await s.uploadToStorage("payment-proofs", "proof.pdf", Buffer.from("x"), "application/pdf", false);
    await expect(s.uploadToStorage("payment-proofs", "proof-2.pdf", Buffer.from("x"), "application/pdf", true))
      .rejects.toThrow("STORAGE_BUCKET_PRIVACY_MISMATCH");
  });

  it("fails closed if local storage is selected outside a non-production DEV runtime", async () => {
    process.env.NODE_ENV = "production";
    await expect(loadStorage()).rejects.toThrow("TENANT_POS_LOCAL_STORAGE_IS_DEV_ONLY");
  });

  it("rejects a private object even when its exact path is requested by a public reader", async () => {
    const s = await loadStorage();
    await s.uploadToStorage("payment-proofs", "private.pdf", Buffer.from("secret"), "application/pdf", false);
    await expect(s.downloadPublicFromStorage("payment-proofs", "private.pdf")).rejects.toThrow("STORAGE_BUCKET_PRIVACY_MISMATCH");
    await expect(s.downloadFromStorage("payment-proofs", "../../etc/passwd")).rejects.toThrow("STORAGE_OBJECT_PATH_INVALID");
  });
});
