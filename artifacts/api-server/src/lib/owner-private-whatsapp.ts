import type { GatewaySendResult } from "./whatsapp-gateway-client";

const CONTRACT = "owner-private-v1";
type Purpose = "verification" | "alert";
type Config = { origin: string; token: string; deviceId: string };
function config(): Config | null {
  if (process.env.CST_WA_OWNER_PRIVATE_TRANSPORT_ENABLED !== "true") return null;
  const raw = process.env.CST_WA_OWNER_PRIVATE_URL?.trim() ?? "";
  const token = process.env.CST_WA_OWNER_PRIVATE_TOKEN?.trim() ?? "";
  const deviceId = process.env.CST_WA_OWNER_PRIVATE_DEVICE_ID?.trim() ?? "";
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:" || u.username || u.password || u.pathname !== "/" || u.search || u.hash) return null;
  if (!token || token === process.env.CST_WA_GATEWAY_TOKEN?.trim() || !/^[A-Za-z0-9_-]{1,80}$/.test(deviceId)) return null;
  const fixture = process.env.NODE_ENV === "test" && u.origin === "https://wa.example.test";
  if (!fixture && (process.env.NODE_ENV !== "production" ||
      process.env.APP_ENV !== "production" || process.env.DISABLE_WHATSAPP_SEND === "true")) return null;
  // A reserved test hostname may never be used from a real runtime.
  if (!fixture && u.hostname.endsWith(".test")) return null;
  return { origin: u.origin, token, deviceId };
}

export function ownerPrivateTransportAvailable(): boolean { return config() !== null; }

async function privateFetch(cfg: Config, path: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    return await fetch(cfg.origin + path, {
      ...init, redirect: "error",
      headers: { Authorization: "Bearer " + cfg.token, ...init.headers },
      signal: controller.signal,
    });
  } finally { clearTimeout(timer); }
}

/** Separate scoped credential and contract; no legacy route, group, redirect,
 * provider body logging, or automatic replay. The gateway must implement and
 * attest the reviewed privacy contract BEFORE we transmit the secret/text. */
export async function sendPrivateOwnerText(phone: string, text: string, key: string, purpose: Purpose): Promise<GatewaySendResult> {
  const cfg = config();
  if (!cfg) return { ok: false, skipped: true, error: "Transport privat Owner belum tersedia" };
  if (!/^628\d{8,12}$/.test(phone) || !/^(owner-contact-[0-9a-f-]{36}|tenant-billing-[0-9a-f]{64})$/.test(key) ||
      (purpose === "verification" ? !key.startsWith("owner-contact-") : !key.startsWith("tenant-billing-"))) {
    return { ok: false, error: "Tujuan atau identitas pesan privat tidak valid" };
  }
  try {
    const readiness = await privateFetch(cfg, "/v1/owner-private/capabilities", { method: "GET" });
    if (!readiness.ok) return { ok: false, error: "Kontrak transport privat Owner tidak tersedia" };
    const cap = await readiness.json() as Record<string, unknown>;
    if (cap.contract !== CONTRACT || cap.groupCopy !== false || cap.verificationRedacted !== true ||
        cap.deviceId !== cfg.deviceId || cap.directOnly !== true) {
      return { ok: false, error: "Kontrak transport privat Owner tidak terpenuhi" };
    }
    const res = await privateFetch(cfg, "/v1/owner-private/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify({ to: phone, type: "text", purpose, text, deviceId: cfg.deviceId }),
    });
    if (!res.ok) return { ok: false, error: "Pengiriman privat Owner tidak terkonfirmasi" };
    const data = await res.json() as Record<string, unknown>;
    const messageId = typeof data.messageId === "string" && /^[0-9a-f-]{16,64}$/i.test(data.messageId) ? data.messageId : null;
    if (data.contract !== CONTRACT || data.groupCopy !== false || !messageId ||
        (data.status !== "queued" && data.status !== "duplicate")) {
      return { ok: false, error: "Pengiriman privat Owner tidak terkonfirmasi" };
    }
    return { ok: true, queued: true, duplicate: data.status === "duplicate", messageId };
  } catch {
    // No provider response, code, URL, phone, or thrown error leaves this adapter.
    return { ok: false, error: "Pengiriman privat Owner tidak terkonfirmasi" };
  }
}
