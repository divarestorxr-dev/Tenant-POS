import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { operationalExpensesTable, tenantBookingsTable } from "@workspace/db/schema";
import { and, eq, like, or } from "drizzle-orm";
import { requireAnyRole } from "../middlewares/auth";
import { downloadFromStorage, getStoragePrivateUrl } from "../lib/supabase-storage";

const router: IRouter = Router();
const PRIVATE_BUCKETS = new Set(["contract-docs", "expense-receipts"]);

router.get(
  "/storage/private/:bucket",
  requireAnyRole("owner", "admin", "finance"),
  async (req, res) => {
    const bucket = typeof req.params.bucket === "string" ? req.params.bucket : "";
    const filePath = typeof req.query.path === "string" ? req.query.path : "";
    if (!PRIVATE_BUCKETS.has(bucket) || !filePath) {
      res.status(404).json({ error: "File tidak ditemukan" });
      return;
    }

    try {
      // Only serve objects that are still referenced by a database record in
      // the active site. Match new same-origin refs, legacy bucket/path refs,
      // and legacy Supabase public/authenticated/signed object URLs.
      const privateUrl = getStoragePrivateUrl(bucket, filePath);
      const rawRef = `${bucket}/${filePath}`;
      const escapedLegacyPath = filePath.replace(/[\\%_]/g, "\\$&");
      const legacySupabaseUrl = `%/storage/v1/object/%/${bucket}/${escapedLegacyPath}`;
      const referenceCondition = or(
        eq(bucket === "contract-docs" ? tenantBookingsTable.documentUrl : operationalExpensesTable.receiptUrl, privateUrl),
        eq(bucket === "contract-docs" ? tenantBookingsTable.documentUrl : operationalExpensesTable.receiptUrl, rawRef),
        like(bucket === "contract-docs" ? tenantBookingsTable.documentUrl : operationalExpensesTable.receiptUrl, legacySupabaseUrl),
      );
      const siteCondition = req.siteId > 0
        ? eq(bucket === "contract-docs" ? tenantBookingsTable.siteId : operationalExpensesTable.siteId, req.siteId)
        : undefined;
      const referenced = bucket === "contract-docs"
        ? (await db.select({ id: tenantBookingsTable.id }).from(tenantBookingsTable).where(and(referenceCondition, siteCondition)).limit(1)).length > 0
        : (await db.select({ id: operationalExpensesTable.id }).from(operationalExpensesTable).where(and(referenceCondition, siteCondition)).limit(1)).length > 0;

      if (!referenced) {
        res.status(404).json({ error: "File tidak ditemukan pada konteks akses ini" });
        return;
      }

      const file = await downloadFromStorage(bucket, filePath);
      const filename = (filePath.split("/").pop() ?? "file").replace(/[^A-Za-z0-9._-]/g, "_");
      const declaredMime = file.contentType.split(";", 1)[0].trim().toLowerCase();
      const safeMime = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(declaredMime)
        ? declaredMime
        : "application/octet-stream";
      const inline = (safeMime.startsWith("image/") && safeMime !== "image/svg+xml") || safeMime === "application/pdf";
      res.setHeader("Content-Type", safeMime);
      res.setHeader("Content-Disposition", `${inline ? "inline" : "attachment"}; filename="${filename}"`);
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.send(file.buffer);
    } catch (error) {
      req.log?.error(error, "Private storage download failed");
      res.status(404).json({ error: "File tidak ditemukan" });
    }
  },
);

export default router;
