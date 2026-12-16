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
    delete process.env.TENANT_POS_LOCAL_STORAGE_MAX_FILE_BYTES;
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
    const metadataPath = path.join(root, "payment-proofs", "proof-001.pdf.meta.json");
    const metadata = JSON.parse(await (await import("node:fs/promises")).readFile(metadataPath, "utf8")) as { dataFile: string };
    const fileStat = await lstat(path.join(root, "payment-proofs", metadata.dataFile));
    const metaStat = await lstat(metadataPath);
    expect(bucketStat.mode & 0o777).toBe(0o700);
    expect(fileStat.mode & 0o777).toBe(0o600);
    expect(metaStat.mode & 0o777).toBe(0o600);
  });

  it("returns private objects as non-public references and round-trips authenticated route URLs", async () => {
    const s = await loadStorage();
    const ref = await s.uploadToStorage("contract-docs", "contracts/lease-001.pdf", Buffer.from("PDF"), "application/pdf", false, { compressImage: false });
    expect(ref).toBe("contract-docs/contracts/lease-001.pdf");
    const privateUrl = s.getStoragePrivateUrl("contract-docs", "contracts/lease-001.pdf");
    expect(privateUrl).toBe("/api/storage/private/contract-docs?path=contracts%2Flease-001.pdf");
    expect(s.getStorageObjectPath(privateUrl, "contract-docs")).toBe("contracts/lease-001.pdf");
    expect(s.getStorageObjectPath(privateUrl, "expense-receipts")).toBeNull();
    expect(s.getStorageObjectPath("https://project.supabase.co/storage/v1/object/public/contract-docs/contracts/legacy.pdf", "contract-docs")).toBe("contracts/legacy.pdf");
    expect(s.isAllowedPublicStorageUrl("/api/storage/public/tenant-logos?path=logo.webp", "tenant-logos")).toBe(true);
    expect(s.isAllowedPublicStorageUrl("/api/storage/public/payment-proofs?path=proof.pdf", "tenant-logos")).toBe(false);
  });

  it("serves public objects only through the same-origin public-storage route", async () => {
    const s = await loadStorage();
    const url = await s.uploadToStorage("tenant-logos", "logo-001.png", Buffer.from("PNG-QA"), "image/png", true, { compressImage: false });
    expect(url).toBe("/api/storage/public/tenant-logos?path=logo-001.png");
    const file = await s.downloadPublicFromStorage("tenant-logos", "logo-001.png");
    expect(file.buffer.toString()).toBe("PNG-QA");
    expect(file.contentType).toBe("image/png");
  });

  it("proxies local DEV logos only through the public tenant-logos bucket", async () => {
    const s = await loadStorage();
    const url = await s.uploadToStorage("tenant-logos", "logo-proxy-001.png", Buffer.from("PNG-LOGO"), "image/png", true, { compressImage: false });
    const { default: logoProxyRouter } = await import("../routes/logo-proxy");
    const app = express();
    app.use("/api", logoProxyRouter);

    const response = await request(app)
      .get("/api/logo-proxy")
      .query({ url });
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toContain("image/png");
    expect(Buffer.from(response.body).toString()).toBe("PNG-LOGO");

    const privateUrl = s.getStoragePrivateUrl("payment-proofs", "secret.pdf");
    const denied = await request(app).get("/api/logo-proxy").query({ url: privateUrl });
    expect(denied.status).toBe(403);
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
    const metadataPath = path.join(root, "payment-proofs", "mode-check.pdf.meta.json");
    const metadata = JSON.parse(await (await import("node:fs/promises")).readFile(metadataPath, "utf8")) as { dataFile: string };
    const objectPath = path.join(root, "payment-proofs", metadata.dataFile);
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

  it("does not create or chmod a missing storage root during public reads", async () => {
    const missingRoot = path.join(root, "uninitialized-storage");
    process.env.TENANT_POS_LOCAL_STORAGE_ROOT = missingRoot;
    const s = await loadStorage();
    await expect(s.downloadPublicFromStorage("tenant-logos", "missing.png"))
      .rejects.toThrow("TENANT_POS_LOCAL_STORAGE_ROOT_NOT_INITIALIZED");
    await expect(lstat(missingRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("creates an initially absent storage root safely under concurrent uploads", async () => {
    const missingRoot = path.join(root, "race-parent", "storage");
    process.env.TENANT_POS_LOCAL_STORAGE_ROOT = missingRoot;
    const s = await loadStorage();
    await Promise.all(Array.from({ length: 8 }, (_, index) =>
      s.uploadToStorage("root-race-proofs", `proof-${index}.pdf`, Buffer.from(`PDF-${index}`), "application/pdf", false, { compressImage: false })
    ));
    const result = await s.downloadFromStorage("root-race-proofs", "proof-7.pdf");
    expect(result.buffer.toString()).toBe("PDF-7");
    expect((await lstat(missingRoot)).mode & 0o777).toBe(0o700);
  });

  it("does not initialize unknown buckets during unauthenticated public reads", async () => {
    const s = await loadStorage();
    await expect(s.downloadPublicFromStorage("payment-proofs", "missing.pdf"))
      .rejects.toThrow("STORAGE_BUCKET_NOT_INITIALIZED");
    await expect(lstat(path.join(root, "payment-proofs"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects object names that collide with internal metadata sidecars", async () => {
    const s = await loadStorage();
    await expect(s.uploadToStorage("payment-proofs", "proof.pdf.meta.json", Buffer.from("x"), "application/json", false, { compressImage: false }))
      .rejects.toThrow("STORAGE_OBJECT_PATH_INVALID");
    await expect(s.uploadToStorage("payment-proofs", "proof.bucket.json", Buffer.from("x"), "application/json", false, { compressImage: false }))
      .rejects.toThrow("STORAGE_OBJECT_PATH_INVALID");
  });

  it("publishes same-key content and metadata as one consistent generation", async () => {
    const s = await loadStorage();
    const values = Array.from({ length: 8 }, (_, index) => ({
      body: `generation-${index}`,
      contentType: index % 2 ? "text/plain" : "application/pdf",
    }));
    await Promise.all(values.map((value) => s.uploadToStorage(
      "payment-proofs", "same-key.pdf", Buffer.from(value.body), value.contentType, false, { compressImage: false },
    )));
    const result = await s.downloadFromStorage("payment-proofs", "same-key.pdf");
    expect(values).toContainEqual({ body: result.buffer.toString(), contentType: result.contentType });
  });

  it("rejects symlinked storage-root ancestry before creating anything in the target", async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), "tenant-pos-root-outside-"));
    const linkedParent = path.join(root, "linked-parent");
    try {
      await symlink(outside, linkedParent);
      process.env.TENANT_POS_LOCAL_STORAGE_ROOT = path.join(linkedParent, "storage");
      const s = await loadStorage();
      await expect(s.uploadToStorage("payment-proofs", "proof.pdf", Buffer.from("x"), "application/pdf", false, { compressImage: false }))
        .rejects.toThrow("TENANT_POS_LOCAL_STORAGE_ROOT_SYMLINK_REFUSED");
      await expect(lstat(path.join(outside, "storage"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("rejects oversized image input before invoking image compression", async () => {
    const s = await loadStorage();
    const oversized = Buffer.alloc(10 * 1024 * 1024 + 1);
    await expect(s.uploadToStorage("payment-proofs", "oversized.png", oversized, "image/png", false))
      .rejects.toThrow("STORAGE_FILE_TOO_LARGE");
  });

  it("rejects configured per-object limits above the 10 MiB compatibility ceiling", async () => {
    process.env.TENANT_POS_LOCAL_STORAGE_MAX_FILE_BYTES = String(10 * 1024 * 1024 + 1);
    await expect(loadStorage()).rejects.toThrow("TENANT_POS_LOCAL_STORAGE_MAX_FILE_BYTES_INVALID");
    delete process.env.TENANT_POS_LOCAL_STORAGE_MAX_FILE_BYTES;
  });

  it("keeps logical deletion idempotent and removes every retained generation", async () => {
    const s = await loadStorage();
    await expect(s.deleteFromStorage("payment-proofs", "not-created.pdf")).resolves.toBeUndefined();
    await s.uploadToStorage("payment-proofs", "delete-me.pdf", Buffer.from("old"), "application/pdf", false, { compressImage: false });
    await s.uploadToStorage("payment-proofs", "delete-me.pdf", Buffer.from("new"), "application/pdf", false, { compressImage: false });
    const directory = path.join(root, "payment-proofs");
    const { readdir } = await import("node:fs/promises");
    expect((await readdir(directory)).filter((name) => name.startsWith("delete-me.pdf.data-")).length).toBe(2);
    await expect(s.deleteFromStorage("payment-proofs", "delete-me.pdf")).resolves.toBeUndefined();
    await expect(s.deleteFromStorage("payment-proofs", "delete-me.pdf")).resolves.toBeUndefined();
    expect((await readdir(directory)).filter((name) => name.startsWith("delete-me.pdf.data-") || name === "delete-me.pdf.meta.json")).toEqual([]);
  });

  it("validates object identifiers before acquiring a pooled client", async () => {
    const s = await loadStorage();
    const { pool } = await import("@workspace/db");
    const connect = vi.spyOn(pool, "connect").mockRejectedValue(new Error("UNEXPECTED_POOL_CONNECT"));
    try {
      await expect(s.downloadFromStorage("payment-proofs", "../invalid.pdf")).rejects.toThrow("STORAGE_OBJECT_PATH_INVALID");
      await expect(s.deleteFromStorage("../invalid", "proof.pdf")).rejects.toThrow("STORAGE_BUCKET_NAME_INVALID");
      expect(connect).not.toHaveBeenCalled();
    } finally {
      connect.mockRestore();
    }
  });

  it("discards the client when BEGIN fails", async () => {
    const s = await loadStorage();
    const { pool } = await import("@workspace/db");
    const failure = new Error("INJECTED_BEGIN_FAILURE");
    const query = vi.fn().mockRejectedValue(failure);
    const release = vi.fn();
    const connect = vi.spyOn(pool, "connect").mockResolvedValue({ query, release } as never);
    try {
      await expect(s.downloadFromStorage("payment-proofs", "proof.pdf")).rejects.toBe(failure);
      expect(query).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledWith("BEGIN");
      expect(release).toHaveBeenCalledWith(failure);
    } finally {
      connect.mockRestore();
    }
  });

  it("destroys a pooled client when rollback fails after a storage operation error", async () => {
    const s = await loadStorage();
    await s.uploadToStorage("payment-proofs", "rollback-seed.pdf", Buffer.from("seed"), "application/pdf", false, { compressImage: false });
    const { pool } = await import("@workspace/db");
    const rollbackFailure = new Error("INJECTED_ROLLBACK_FAILURE");
    const query = vi.fn(async (statement: string) => {
      if (statement === "ROLLBACK") throw rollbackFailure;
      return { rows: [] };
    });
    const release = vi.fn();
    const connect = vi.spyOn(pool, "connect").mockResolvedValue({ query, release } as never);
    try {
      await expect(s.downloadFromStorage("payment-proofs", "missing-after-lock.pdf"))
        .rejects.toMatchObject({ code: "ENOENT" });
      expect(query).toHaveBeenCalledWith("ROLLBACK");
      expect(release).toHaveBeenCalledWith(rollbackFailure);
    } finally {
      connect.mockRestore();
    }
  });

  it("serializes concurrent read, overwrite, and delete operations without exposing partial generations", async () => {
    const s = await loadStorage();
    const key = "race-read-write-delete.pdf";
    const allowed = ["generation-a", "generation-b", "generation-c"];
    await s.uploadToStorage("payment-proofs", key, Buffer.from(allowed[0]!), "application/pdf", false, { compressImage: false });
    const operations = Array.from({ length: 24 }, (_, index) => {
      if (index % 4 === 0) return s.deleteFromStorage("payment-proofs", key);
      if (index % 4 === 1) return s.uploadToStorage("payment-proofs", key, Buffer.from(allowed[(index / 4) % allowed.length | 0]!), "application/pdf", false, { compressImage: false });
      return s.downloadFromStorage("payment-proofs", key).then((result) => {
        expect(allowed).toContain(result.buffer.toString());
        expect(result.contentType).toBe("application/pdf");
      }).catch((error: Error) => {
        expect(error.message).toMatch(/ENOENT|STORAGE_BUCKET_NOT_INITIALIZED|STORAGE_OBJECT_METADATA_INVALID/);
      });
    });
    await Promise.all(operations);
    const directory = path.join(root, "payment-proofs");
    const { readdir } = await import("node:fs/promises");
    const entries = await readdir(directory);
    expect(entries.some((name) => name.startsWith(".tmp-"))).toBe(false);
  });

  it("supports the maximum 180-character object basename with short internal temp names", async () => {
    const s = await loadStorage();
    const filename = `${"a".repeat(176)}.pdf`;
    const ref = await s.uploadToStorage("payment-proofs", filename, Buffer.from("PDF"), "application/pdf", false, { compressImage: false });
    expect(ref).toBe(`payment-proofs/${filename}`);
    const result = await s.downloadFromStorage("payment-proofs", filename);
    expect(result.buffer.toString()).toBe("PDF");
  });


  it("rejects a private object even when its exact path is requested by a public reader", async () => {
    const s = await loadStorage();
    await s.uploadToStorage("payment-proofs", "private.pdf", Buffer.from("secret"), "application/pdf", false);
    await expect(s.downloadPublicFromStorage("payment-proofs", "private.pdf")).rejects.toThrow("STORAGE_BUCKET_PRIVACY_MISMATCH");
    await expect(s.downloadFromStorage("payment-proofs", "../../etc/passwd")).rejects.toThrow("STORAGE_OBJECT_PATH_INVALID");
  });
});
