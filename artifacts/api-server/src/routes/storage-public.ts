import { Router, type IRouter } from "express";
import { downloadPublicFromStorage } from "../lib/supabase-storage";
import { publicReadRateLimiter } from "../middlewares/rate-limit";

const router: IRouter = Router();

// Public access is permitted only for objects in buckets explicitly marked public.
// Private payment proofs continue to use authenticated, tenant-scoped backend routes.
router.get("/storage/public/:bucket", publicReadRateLimiter, async (req, res) => {
  const bucket = typeof req.params.bucket === "string" ? req.params.bucket : "";
  const filePath = typeof req.query.path === "string" ? req.query.path : "";
  if (!bucket || !filePath) {
    res.status(400).json({ error: "Lokasi file tidak valid" });
    return;
  }
  try {
    const file = await downloadPublicFromStorage(bucket, filePath);
    const safeFilename = filePath.split("/").pop()?.replace(/[^A-Za-z0-9._-]/g, "_") || "file";
    const declaredMime = file.contentType.split(";", 1)[0].trim().toLowerCase();
    const safeMime = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(declaredMime)
      ? declaredMime
      : "application/octet-stream";
    const inline = (safeMime.startsWith("image/") && safeMime !== "image/svg+xml") || safeMime === "application/pdf";
    res.setHeader("Content-Type", safeMime);
    res.setHeader("Content-Disposition", `${inline ? "inline" : "attachment"}; filename="${safeFilename}"`);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(file.buffer);
  } catch (error) {
    const code = error instanceof Error ? error.message : "STORAGE_PUBLIC_READ_FAILED";
    if (code === "STORAGE_OBJECT_PRIVATE") {
      res.status(404).json({ error: "File tidak ditemukan" });
      return;
    }
    if (code === "STORAGE_OBJECT_PATH_INVALID") {
      res.status(400).json({ error: "Lokasi file tidak valid" });
      return;
    }
    res.status(404).json({ error: "File tidak ditemukan" });
  }
});

export default router;
