import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtemp, lstat, readFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import express from "express";
import request from "supertest";

// Filesystem and HTTP route are real; advisory DB lock mocked for this suite.
// No network, real credentials, WA worker, or active database is involved.
vi.mock("@workspace/db", () => ({
  pool: { connect: async () => ({query: async () => ({}), release: () => undefined}) },
}));
vi.mock("../lib/logger", () => ({logger:{warn:vi.fn(),info:vi.fn(),error:vi.fn()}}));

let root = "";
let storage: typeof import("../lib/supabase-storage");
let signer: typeof import("../lib/dev-private-receipt-link");
let app: express.Express;
const object = "receipts/10/QA-RECEIPT.pdf";
const pdf = Buffer.from("%PDF-1.7\nsynthetic only\n%%EOF");
const route = "/api/storage/dev-private-receipt";

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "tenant-receipt-dev-qa-"));
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("APP_ENV", "development");
  vi.stubEnv("TENANT_POS_STORAGE_DRIVER", "local");
  vi.stubEnv("TENANT_POS_LOCAL_STORAGE_ROOT", root);
  vi.stubEnv("TENANT_PRIVATE_RECEIPT_ENABLED", "true");
  vi.stubEnv("TENANT_PRIVATE_RECEIPT_BUCKET", "tenant-receipt-pdfs-private");
  vi.stubEnv("TENANT_PRIVATE_RECEIPT_DEV_ORIGIN", "https://tenant-pos-dev.cstlogistic.co.id");
  vi.stubEnv("TENANT_PRIVATE_RECEIPT_DEV_SIGNING_KEY", randomBytes(32).toString("hex"));
  vi.resetModules();
  storage = await import("../lib/supabase-storage");
  signer = await import("../lib/dev-private-receipt-link");
  const {default: router} = await import("../routes/storage-dev-private-receipt");
  const {default: publicRouter} = await import("../routes/storage-public");
  app = express();
  app.use("/api",router,publicRouter);
});
afterEach(async () => {
  await rm(root, {recursive:true,force:true});
  vi.unstubAllEnvs();
  vi.resetModules();
});

function params(url: string) {return Object.fromEntries(new URL(url).searchParams.entries());}

describe("isolated DEV private receipt storage", () => {
  it("stages a signed PDF and reads identical bytes via capability", async () => {
    const url = await storage.stagePrivateReceiptPdf(object,pdf);
    expect(new URL(url).origin).toBe("https://tenant-pos-dev.cstlogistic.co.id");
    const response = await request(app).get(route).query(params(url));
    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.headers["content-type"]).toContain("application/pdf");
    expect(Buffer.from(response.body)).toEqual(pdf);
    const dir = path.join(root,signer.PRIVATE_RECEIPT_BUCKET);
    const meta = path.join(dir,object + ".meta.json");
    const objectMetadata = JSON.parse(await readFile(meta,"utf8"));
    expect(objectMetadata.isPublic).toBe(false);
    expect((await lstat(dir)).mode & 0o777).toBe(0o700);
    expect((await lstat(meta)).mode & 0o777).toBe(0o600);
    expect((await lstat(path.join(path.dirname(meta),objectMetadata.dataFile))).mode & 0o777).toBe(0o600);
  });
  it("does not replace an existing PDF", async () => {
    await storage.stagePrivateReceiptPdf(object,pdf);
    await expect(storage.stagePrivateReceiptPdf(object,Buffer.from("%PDF-changed"))).rejects.toThrow("STORAGE_OBJECT_ALREADY_EXISTS");
    expect((await storage.downloadFromStorage(signer.PRIVATE_RECEIPT_BUCKET,object)).buffer).toEqual(pdf);
  });
  it("rejects unsigned access and public route access", async () => {
    await storage.stagePrivateReceiptPdf(object,pdf);
    expect((await request(app).get(route).query({path:object})).status).toBe(404);
    expect((await request(app).get("/api/storage/public/"+signer.PRIVATE_RECEIPT_BUCKET).query({path:object})).status).toBe(404);
  });
  it("rejects tampered path, signature, expiry", async () => {
    const query = params(await storage.stagePrivateReceiptPdf(object,pdf));
    for (const patch of [{path:"receipts/11/QA.pdf"},{sig:"0".repeat(64)},{expires:String(Number(query.expires)+1)}]) {
      expect((await request(app).get(route).query({...query,...patch})).status).toBe(404);
    }
  });
  it("rejects a valid but expired link", async () => {
    await storage.stagePrivateReceiptPdf(object,pdf);
    const expired=signer.signDevPrivateReceipt(object,Date.now()-901000);
    expect((await request(app).get(route).query(params(expired))).status).toBe(404);
  });
  it("rejects path traversal and invalid PDF", async () => {
    await expect(storage.stagePrivateReceiptPdf("receipts/10/../other.pdf",pdf)).rejects.toThrow();
    await expect(storage.stagePrivateReceiptPdf(object,Buffer.from("not-pdf"))).rejects.toThrow();
  });
  it("fails closed for missing signing key or wrong origin", async () => {
    vi.stubEnv("TENANT_PRIVATE_RECEIPT_DEV_SIGNING_KEY","");
    await expect(storage.stagePrivateReceiptPdf(object,pdf)).rejects.toThrow();
    vi.stubEnv("TENANT_PRIVATE_RECEIPT_DEV_SIGNING_KEY",randomBytes(32).toString("hex"));
    vi.stubEnv("TENANT_PRIVATE_RECEIPT_DEV_ORIGIN","https://evil.invalid");
    await expect(storage.stagePrivateReceiptPdf(object,pdf)).rejects.toThrow();
    await expect(lstat(path.join(root,signer.PRIVATE_RECEIPT_BUCKET))).rejects.toThrow();
  });
  it("rejects even valid signed links when disabled or in production", async () => {
    const q=params(await storage.stagePrivateReceiptPdf(object,pdf));
    vi.stubEnv("TENANT_PRIVATE_RECEIPT_ENABLED","false");
    expect((await request(app).get(route).query(q)).status).toBe(404);
    vi.stubEnv("TENANT_PRIVATE_RECEIPT_ENABLED","true");
    vi.stubEnv("NODE_ENV","production");
    expect((await request(app).get(route).query(q)).status).toBe(404);
  });
});
