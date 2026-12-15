import { Router, type IRouter } from "express";
import { downloadPublicFromStorage, isAllowedPublicStorageUrl } from "../lib/supabase-storage";

const router: IRouter = Router();
const MAX_LOGO_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

export function isAllowedUrl(url: string): boolean {
  return isAllowedPublicStorageUrl(url, "tenant-logos");
}

/** Public-only logo proxy. Never attaches a service-role key or follows redirects. */
router.get("/logo-proxy", async (req, res) => {
  const raw = req.query["url"];
  if (typeof raw !== "string" || !raw) {
    res.status(400).json({ error: "Parameter url diperlukan" });
    return;
  }

  // Express has already decoded the query parameter once; do not decode it again.
  const targetUrl = raw;
  if (!isAllowedUrl(targetUrl)) {
    res.status(403).json({ error: "Hanya logo tenant publik yang dapat diakses" });
    return;
  }

  try {
    let contentType = "";
    let buffer: Buffer;

    if (targetUrl.startsWith("/")) {
      // Local DEV logo URLs are resolved from the explicitly public tenant-logos bucket.
      const parsed = new URL(targetUrl, "https://tenant-pos.local");
      const objectPath = parsed.searchParams.get("path");
      if (!objectPath) {
        res.status(404).json({ error: "Logo tidak ditemukan" });
        return;
      }
      const localFile = await downloadPublicFromStorage("tenant-logos", objectPath);
      contentType = localFile.contentType.split(";", 1)[0].trim().toLowerCase();
      buffer = localFile.buffer;
    } else {
      const upstream = await fetch(targetUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
        headers: { Accept: "image/jpeg,image/png,image/webp,image/gif" },
      });
      if (upstream.status >= 300 && upstream.status < 400) {
        res.status(502).json({ error: "Redirect storage tidak diizinkan" });
        return;
      }
      if (!upstream.ok) {
        res.status(404).json({ error: "Logo tidak ditemukan" });
        return;
      }
      contentType = (upstream.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
      const declaredLength = Number(upstream.headers.get("content-length") ?? 0);
      if (declaredLength > 0 && declaredLength > MAX_LOGO_BYTES) {
        res.status(413).json({ error: "Ukuran logo tidak diizinkan" });
        return;
      }
      if (!upstream.body) {
        res.status(502).json({ error: "Body logo kosong" });
        return;
      }
      const reader = upstream.body.getReader();
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_LOGO_BYTES) {
          await reader.cancel().catch(() => undefined);
          res.status(413).json({ error: "Ukuran logo tidak diizinkan" });
          return;
        }
        chunks.push(Buffer.from(value));
      }
      buffer = Buffer.concat(chunks, totalBytes);
    }

    if (!ALLOWED_IMAGE_TYPES.has(contentType)) {
      res.status(415).json({ error: "Jenis logo tidak diizinkan" });
      return;
    }
    if (buffer.byteLength === 0 || buffer.byteLength > MAX_LOGO_BYTES) {
      res.status(413).json({ error: "Ukuran logo tidak diizinkan" });
      return;
    }
    res.set({
      "Content-Type": contentType,
      "Content-Length": String(buffer.byteLength),
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    });
    res.send(buffer);
  } catch {
    res.status(502).json({ error: "Gagal menghubungi storage" });
  }
});

export default router;
