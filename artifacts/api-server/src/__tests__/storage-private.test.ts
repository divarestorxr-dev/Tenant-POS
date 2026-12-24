import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { db } from "@workspace/db";
import { operationalExpensesTable } from "@workspace/db/schema";
import { createTestBooking, createTestTenant, getDefaultSiteId, getSportSiteId, cleanupAll } from "./helpers/factory";

vi.mock("../middlewares/auth", () => ({
  requireAnyRole: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../lib/supabase-storage", () => ({
  getStoragePrivateUrl: (bucket: string, filePath: string) => `/api/storage/private/${encodeURIComponent(bucket)}?path=${encodeURIComponent(filePath)}`,
  downloadFromStorage: vi.fn(async (_bucket: string, filePath: string) => ({
    buffer: Buffer.from(`private:${filePath}`),
    contentType: "application/pdf",
  })),
}));

let app: express.Express;
let defaultSiteId: number;
let sportSiteId: number;
let expenseId: number;

beforeAll(async () => {
  defaultSiteId = await getDefaultSiteId();
  sportSiteId = await getSportSiteId();
  const { default: router } = await import("../routes/storage-private");
  app = express();
  app.use((req, _res, next) => {
    req.siteId = Number(req.header("x-site-id") ?? defaultSiteId);
    req.user = { role: "admin", dbId: "storage-private-test" } as any;
    next();
  });
  app.use("/api", router);

  const defaultTenant = await createTestTenant({ siteId: defaultSiteId });
  const defaultBooking = await createTestBooking(defaultTenant.id, {
    siteId: defaultSiteId,
    documentUrl: "/api/storage/private/contract-docs?path=contracts%2Fdefault.pdf",
  });
  const sportTenant = await createTestTenant({ siteId: sportSiteId });
  await createTestBooking(sportTenant.id, {
    siteId: sportSiteId,
    documentUrl: "/api/storage/private/contract-docs?path=contracts%2Fsport.pdf",
  });
  await createTestBooking(defaultTenant.id, {
    siteId: defaultSiteId,
    documentUrl: "https://legacy-project.supabase.co/storage/v1/object/public/contract-docs/contracts/legacy.pdf",
  });
  const [expense] = await db.insert(operationalExpensesTable).values({
    siteId: defaultSiteId,
    category: "testing",
    amount: "1000",
    paymentMethod: "cash",
    receiptUrl: "/api/storage/private/expense-receipts?path=receipts%2Fdefault.pdf",
  }).returning({ id: operationalExpensesTable.id });
  expenseId = expense!.id;
  void defaultBooking;
});

afterAll(async () => {
  if (expenseId) await db.delete(operationalExpensesTable).where(eq(operationalExpensesTable.id, expenseId));
  await cleanupAll();
});

describe("private storage route database reference and site scope", () => {
  it("serves a contract document only when referenced by a booking in the selected site", async () => {
    const allowed = await request(app).get("/api/storage/private/contract-docs")
      .set("x-site-id", String(defaultSiteId)).query({ path: "contracts/default.pdf" });
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
    expect(Buffer.from(allowed.body).toString()).toBe("private:contracts/default.pdf");

    const crossSite = await request(app).get("/api/storage/private/contract-docs")
      .set("x-site-id", String(sportSiteId)).query({ path: "contracts/default.pdf" });
    expect(crossSite.status).toBe(404);
  });

  it("recognizes legacy Supabase object references but still enforces the active site", async () => {
    const allowed = await request(app).get("/api/storage/private/contract-docs")
      .set("x-site-id", String(defaultSiteId)).query({ path: "contracts/legacy.pdf" });
    expect(allowed.status).toBe(200);

    const crossSite = await request(app).get("/api/storage/private/contract-docs")
      .set("x-site-id", String(sportSiteId)).query({ path: "contracts/legacy.pdf" });
    expect(crossSite.status).toBe(404);
  });

  it("serves an expense receipt only when referenced by an expense in the selected site", async () => {
    const allowed = await request(app).get("/api/storage/private/expense-receipts")
      .set("x-site-id", String(defaultSiteId)).query({ path: "receipts/default.pdf" });
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);

    const crossSite = await request(app).get("/api/storage/private/expense-receipts")
      .set("x-site-id", String(sportSiteId)).query({ path: "receipts/default.pdf" });
    expect(crossSite.status).toBe(404);
  });

  it("does not serve unreferenced objects or unknown private buckets", async () => {
    const missing = await request(app).get("/api/storage/private/contract-docs")
      .set("x-site-id", String(defaultSiteId)).query({ path: "contracts/orphan.pdf" });
    expect(missing.status).toBe(404);
    const unknown = await request(app).get("/api/storage/private/payment-proofs")
      .set("x-site-id", String(defaultSiteId)).query({ path: "proofs/x.pdf" });
    expect(unknown.status).toBe(404);
  });
});
