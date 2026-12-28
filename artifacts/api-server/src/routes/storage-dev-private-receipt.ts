import { Router, type IRouter } from "express";
import { PRIVATE_RECEIPT_BUCKET, verifyDevPrivateReceipt } from "../lib/dev-private-receipt-link";
import { downloadFromStorage } from "../lib/supabase-storage";
import { publicReadRateLimiter } from "../middlewares/rate-limit";

const router: IRouter = Router();
// Bearer capability restricted to DEV, one dedicated private bucket, exact
// object path and short expiry. Never mounts a general private storage proxy.
router.get("/storage/dev-private-receipt", publicReadRateLimiter, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  try {
    const path = verifyDevPrivateReceipt(req.query.path, req.query.expires, req.query.sig);
    const file = await downloadFromStorage(PRIVATE_RECEIPT_BUCKET, path);
    if (file.contentType !== "application/pdf" || file.buffer.length > 1024 * 1024 ||
        file.buffer.subarray(0, 5).toString() !== "%PDF-") throw new Error("PRIVATE_RECEIPT_INVALID_FILE");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", "attachment; filename=\"receipt.pdf\"");
    res.send(file.buffer);
  } catch {
    res.status(404).json({ error: "File tidak ditemukan" });
  }
});
export default router;
