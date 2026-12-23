import { logger } from "./logger";

export interface GatewaySendResult {
  ok: boolean;
  skipped?: boolean;
  queued?: boolean;
  duplicate?: boolean;
  messageId?: string | null;
  response?: unknown;
  error?: string;
}

export interface GatewayStatus {
  configured: boolean;
  connected: boolean | null;
  provider: "CST WA Gateway";
  message: string;
  onlineWorkers?: number;
  queueCount?: number;
  workers?: Array<Record<string, unknown>>;
}

function gatewayBaseUrl(): string {
  return (process.env.CST_WA_GATEWAY_URL ?? "https://wa.cstlogistic.co.id").replace(/\/+$/, "");
}

function gatewayToken(): string {
  return process.env.CST_WA_GATEWAY_TOKEN?.trim() ?? "";
}

function gatewayDeviceId(): string | undefined {
  const value = process.env.CST_WA_DEVICE_ID?.trim();
  return value || undefined;
}

export function isCstWaGatewayConfigured(): boolean {
  // DEV/test must never contact a real gateway, even when a production token
  // happens to be present in the preview environment.
  // The reserved .test hostname is permitted only in unit tests with mocked fetch.
  const fixture = process.env.NODE_ENV === "test" &&
    gatewayBaseUrl() === "https://wa.example.test";
  if (!fixture && (
    process.env.NODE_ENV !== "production" ||
    process.env.APP_ENV === "development" ||
    process.env.DISABLE_WHATSAPP_SEND === "true"
  )) return false;
  return gatewayToken().length > 0;
}

export function normalizeWhatsappDestination(value: string): string {
  const trimmed = value.trim();
  if (/^[0-9]+(?:-[0-9]+)?@g\.us$/.test(trimmed)) return trimmed;

  const digits = trimmed.replace(/\D/g, "");
  if (digits.startsWith("0")) return "62" + digits.slice(1);
  if (digits.startsWith("62")) return digits;
  return "62" + digits;
}

async function gatewayFetch(
  path: string,
  init: RequestInit = {},
  requireAuth = true,
): Promise<Response> {
  const key = gatewayToken();
  if (requireAuth && !key) {
    throw new Error("CST_WA_GATEWAY_TOKEN belum dikonfigurasi");
  }

  const controller = new AbortController();
  const timeoutMs = Number(process.env.CST_WA_GATEWAY_TIMEOUT_MS ?? "15000");
  const timeoutId = setTimeout(() => controller.abort(), Number.isFinite(timeoutMs) ? timeoutMs : 15000);

  try {
    return await fetch(`${gatewayBaseUrl()}${path}`, {
      ...init,
      headers: {
        ...(requireAuth ? { Authorization: `Bearer ${key}` } : {}),
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

function responseError(data: Record<string, unknown>, status: number): string {
  const raw = data["error"] ?? data["message"] ?? data["detail"] ?? `HTTP ${status}`;
  return `CST WA Gateway: ${String(raw)}`;
}

async function sendPayload(
  payload: Record<string, unknown>,
  idempotencyKey?: string,
  path: "/v1/messages" | "/v1/messages/private-document" = "/v1/messages",
  sensitive = false,
): Promise<GatewaySendResult> {
  if (!isCstWaGatewayConfigured()) {
    logger.warn("[wa-gateway] CST_WA_GATEWAY_TOKEN belum dikonfigurasi");
    return { ok: true, skipped: true, error: "CST_WA_GATEWAY_TOKEN belum dikonfigurasi" };
  }

  try {
    const res = await gatewayFetch(path, {
      method: "POST",
      headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined,
      body: JSON.stringify({
        ...(gatewayDeviceId() ? { deviceId: gatewayDeviceId() } : {}),
        ...payload,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;

    if (!res.ok) {
      const error = sensitive ? "CST WA Gateway gagal mengirim verifikasi" : responseError(data, res.status);
      logger.error(sensitive ? {status:res.status} : { status: res.status, data }, "[wa-gateway] pengiriman gagal");
      return sensitive ? {ok:false,error} : { ok: false, error, response: data };
    }

    const status = String(data["status"] ?? "").toLowerCase();
    const messageId = typeof data["messageId"] === "string" ? data["messageId"] : null;
    const duplicate = status === "duplicate";
    const queued = status === "queued" || duplicate;

    if (!queued) {
      return {
        ok: false,
        error: `CST WA Gateway mengembalikan status tidak dikenal: ${status || "kosong"}`,
        response: data,
      };
    }

    return { ok: true, queued, duplicate, messageId, response: data };
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === "AbortError";
    const error = isTimeout
      ? "CST WA Gateway timeout"
      : err instanceof Error
        ? err.message
        : String(err);
    logger.error(sensitive ? {} : { err }, "[wa-gateway] request gagal");
    return { ok: false, error: sensitive ? "CST WA Gateway gagal mengirim verifikasi" : error };
  }
}

export async function sendGatewayText(
  to: string,
  text: string,
  idempotencyKey?: string,
): Promise<GatewaySendResult> {
  const normalized = normalizeWhatsappDestination(to);
  if (normalized.endsWith("@g.us")) {
    return sendGatewayGroupText(normalized, text, idempotencyKey);
  }

  return sendPayload(
    {
      to: normalized,
      type: "text",
      text,
    },
    idempotencyKey,
  );
}

/** Sensitive contact challenge: never log/return a provider response that may echo the code. */
export async function sendGatewayVerificationText(to: string, text: string, key: string): Promise<GatewaySendResult> {
  const normalized = normalizeWhatsappDestination(to);
  if (!/^628\d{8,12}$/.test(normalized)) return {ok:false,error:"Invalid verification destination"};
  const result = await sendPayload({to:normalized,type:"text",text},key,"/v1/messages",true);
  return {ok:result.ok,queued:result.queued,skipped:result.skipped,messageId:result.messageId};
}

type GatewayGroupRecord = {
  id: string;
  deviceId?: string;
  jid: string;
  name?: string | null;
  subject?: string | null;
  isActive?: boolean;
};

const groupIdCache = new Map<string, { groupId: string; expiresAt: number }>();
const GROUP_ID_CACHE_MS = 5 * 60 * 1000;

async function resolveGatewayGroupId(groupJid: string): Promise<string> {
  const normalizedJid = groupJid.trim();
  if (!/^[0-9]+(?:-[0-9]+)?@g\.us$/.test(normalizedJid)) {
    throw new Error("ADMIN_WA_GROUP format tidak valid");
  }

  const cached = groupIdCache.get(normalizedJid);
  if (cached && cached.expiresAt > Date.now()) return cached.groupId;
  if (cached) groupIdCache.delete(normalizedJid);

  const deviceId = gatewayDeviceId();
  const query = deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : "";
  const res = await gatewayFetch(`/v1/groups${query}`, { method: "GET" });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;

  if (!res.ok) {
    throw new Error(responseError(data, res.status));
  }

  const groups = Array.isArray(data["groups"])
    ? (data["groups"] as Array<Record<string, unknown>>)
    : [];
  const match = groups.find((group) =>
    String(group["jid"] ?? "") === normalizedJid &&
    group["isActive"] !== false,
  );

  const groupId = typeof match?.["id"] === "string" ? match["id"] : "";
  if (!groupId) {
    throw new Error("CST WA Gateway: GROUP_NOT_FOUND_FOR_TENANT_POS_DEVICE");
  }

  groupIdCache.set(normalizedJid, {
    groupId,
    expiresAt: Date.now() + GROUP_ID_CACHE_MS,
  });
  return groupId;
}

export async function sendGatewayGroupText(
  groupJid: string,
  text: string,
  idempotencyKey?: string,
): Promise<GatewaySendResult> {
  if (!isCstWaGatewayConfigured()) {
    logger.warn("[wa-gateway] CST_WA_GATEWAY_TOKEN belum dikonfigurasi");
    return { ok: true, skipped: true, error: "CST_WA_GATEWAY_TOKEN belum dikonfigurasi" };
  }

  try {
    const groupId = await resolveGatewayGroupId(groupJid);
    return await sendPayload(
      {
        groupId,
        type: "text",
        text,
      },
      idempotencyKey,
    );
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logger.error({ err, groupJid }, "[wa-gateway] pengiriman group gagal");
    return { ok: false, error };
  }
}

function mediaDescriptor(fileUrl: string): {
  type: "image" | "video" | "audio" | "document";
  fileName?: string;
  mimetype?: string;
} {
  let pathname = "";
  try {
    pathname = new URL(fileUrl).pathname.toLowerCase();
  } catch {
    pathname = fileUrl.toLowerCase();
  }
  const fileName = decodeURIComponent(pathname.split("/").pop() || "lampiran");

  if (/\.(png|jpe?g|webp)$/i.test(pathname)) {
    const mimetype = pathname.endsWith(".png")
      ? "image/png"
      : pathname.endsWith(".webp")
        ? "image/webp"
        : "image/jpeg";
    return { type: "image", mimetype };
  }
  if (/\.(mp4|mov|webm)$/i.test(pathname)) {
    return { type: "video", mimetype: pathname.endsWith(".webm") ? "video/webm" : "video/mp4" };
  }
  if (/\.(mp3|ogg|m4a|wav)$/i.test(pathname)) {
    return { type: "audio", mimetype: pathname.endsWith(".ogg") ? "audio/ogg" : "audio/mpeg" };
  }
  return {
    type: "document",
    fileName,
    mimetype: pathname.endsWith(".pdf") ? "application/pdf" : "application/octet-stream",
  };
}

export async function sendGatewayMedia(
  to: string,
  caption: string,
  fileUrl: string,
  idempotencyKey?: string,
): Promise<GatewaySendResult> {
  if (!isCstWaGatewayConfigured()) {
    return { ok: true, skipped: true, error: "DEV WhatsApp sending disabled" };
  }
  const media = mediaDescriptor(fileUrl);
  const normalized = normalizeWhatsappDestination(to);

  if (normalized.endsWith("@g.us")) {
    try {
      const groupId = await resolveGatewayGroupId(normalized);
      return sendPayload(
        {
          groupId,
          type: media.type,
          mediaUrl: fileUrl,
          ...(caption ? { caption } : {}),
          ...(media.fileName ? { fileName: media.fileName } : {}),
          ...(media.mimetype ? { mimetype: media.mimetype } : {}),
        },
        idempotencyKey,
      );
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      logger.error({ err, groupJid: normalized }, "[wa-gateway] pengiriman media group gagal");
      return { ok: false, error };
    }
  }

  return sendPayload(
    {
      to: normalized,
      type: media.type,
      mediaUrl: fileUrl,
      ...(caption ? { caption } : {}),
      ...(media.fileName ? { fileName: media.fileName } : {}),
      ...(media.mimetype ? { mimetype: media.mimetype } : {}),
    },
    idempotencyKey,
  );
}

/**
 * Explicit personal-only PDF transport. Never falls back to /v1/messages:
 * older Gateways do not guarantee that a document avoids group mirroring.
 * The caller must provide a short-lived, privately authorized HTTPS URL,
 * and reconcile the returned message ID before any retry.
 */
export async function sendGatewayPrivateReceiptPdf(
  phone: string,
  pdfUrl: string,
  receiptNumber: string,
  paymentId: number,
): Promise<GatewaySendResult> {
  const normalized = normalizeWhatsappDestination(phone);
  if (!/^\+?[0-9\s()-]{8,32}$/.test(phone) ||
      !/^62[0-9]{8,15}$/.test(normalized) ||
      !Number.isSafeInteger(paymentId) || paymentId <= 0 ||
      !/^[A-Z0-9-]{1,80}$/.test(receiptNumber)) {
    return { ok: false, error: "INVALID_PRIVATE_RECEIPT" };
  }
  try {
    const url = new URL(pdfUrl);
    if (url.protocol !== "https:") return { ok: false, error: "PRIVATE_RECEIPT_HTTPS_REQUIRED" };
  } catch {
    return { ok: false, error: "PRIVATE_RECEIPT_HTTPS_REQUIRED" };
  }
  const key = `tenant-receipt:${paymentId}:${receiptNumber}`;
  return sendPayload({
    to: normalized,
    type: "document",
    mediaUrl: pdfUrl,
    fileName: `${receiptNumber}.pdf`,
    mimetype: "application/pdf",
    caption: `Kwitansi pembayaran ${receiptNumber}`,
  }, key, "/v1/messages/private-document");
}

/** Status khusus device yang ditetapkan untuk Tenant POS, bukan status global gateway. */
export async function isTenantPosWaOnline(): Promise<boolean> {
  if (!isCstWaGatewayConfigured()) return false;
  try {
    const res = await gatewayFetch("/v1/devices", { method: "GET" });
    if (!res.ok) return false;
    const payload = (await res.json()) as { devices?: Array<{ deviceId?: string; status?: string; enabled?: boolean; lastHeartbeatAt?: string | null }> };
    const id = gatewayDeviceId() ?? "tenant-pos";
    const device = payload.devices?.find((d) => d.deviceId === id);
    if (!device || !device.enabled || device.status?.toUpperCase() !== "ONLINE") return false;
    if (!device.lastHeartbeatAt) return false;
    const lastSeen = Date.parse(device.lastHeartbeatAt);
    return Number.isFinite(lastSeen) && Date.now() - lastSeen < 90_000 && Date.now() >= lastSeen - 30_000;
  } catch (error) {
    logger.warn({ err: error }, "[wa-gateway] gagal membaca device Tenant POS");
    return false;
  }
}

export type GatewayMessageDeliveryStatus = "queued" | "processing" | "sent" | "delivered" | "read" | "failed" | "unknown";

/** Read-only; never infer SENT from a queued/accepted response. */
export async function getTenantPosMessageStatus(messageId: string): Promise<GatewayMessageDeliveryStatus> {
  if (!isCstWaGatewayConfigured() || !/^[0-9a-f-]{16,64}$/i.test(messageId)) return "unknown";
  try {
    const res = await gatewayFetch(`/v1/messages/${encodeURIComponent(messageId)}`, { method: "GET" });
    if (!res.ok) return "unknown";
    const value = String(((await res.json()) as { status?: string }).status ?? "").toLowerCase();
    if (["queued", "processing", "sent", "delivered", "read", "failed"].includes(value)) {
      return value as GatewayMessageDeliveryStatus;
    }
    return "unknown";
  } catch (error) {
    logger.warn({ err: error, messageId }, "[wa-gateway] gagal memeriksa delivery");
    return "unknown";
  }
}

export async function getCstWaGatewayStatus(): Promise<GatewayStatus> {
  const configured = isCstWaGatewayConfigured();
  if (!configured) {
    return { configured: false, connected: false, provider: "CST WA Gateway",
      message: "Token pengiriman CST WA Gateway belum dikonfigurasi untuk Tenant POS" };
  }
  try {
    // The public /v1/status is service-wide and has no device information.
    // Use this API client's authenticated, company-scoped registry instead.
    const res = await gatewayFetch("/v1/devices", { method: "GET" });
    if (!res.ok) {
      return { configured, connected: null, provider: "CST WA Gateway",
        message: res.status === 403
          ? "Akses pembacaan status perangkat ditolak: API Client memerlukan scope messages:read"
          : `Status perangkat tidak dapat diperiksa (HTTP ${res.status})` };
    }
    const data = (await res.json()) as { devices?: Array<Record<string, unknown>> };
    if (!Array.isArray(data.devices)) {
      return { configured, connected: null, provider: "CST WA Gateway",
        message: "Respons daftar perangkat CST WA Gateway tidak valid" };
    }
    const deviceId = gatewayDeviceId();
    const devices = data.devices.filter(d => !deviceId || d.deviceId === deviceId);
    if (devices.length === 0) {
      return { configured, connected: false, provider: "CST WA Gateway",
        message: deviceId ? `Perangkat ${deviceId} tidak terdaftar pada API Client` : "Tidak ada perangkat untuk API Client Tenant POS",
        onlineWorkers: 0, workers: [] };
    }
    const workers = devices.map(d => ({
      deviceId: d.deviceId, status: d.status, workerId: d.workerId,
      lastHeartbeatAt: d.lastHeartbeatAt, enabled: d.enabled,
    }));
    const onlineWorkers = devices.filter(d => d.enabled !== false && String(d.status).toUpperCase() === "ONLINE").length;
    const connected = onlineWorkers > 0;
    return { configured, connected, provider: "CST WA Gateway",
      message: connected ? `WhatsApp Tenant POS terhubung: ${onlineWorkers} perangkat online`
        : "Perangkat WhatsApp Tenant POS belum online; periksa status dan pairing perangkat",
      onlineWorkers, workers };
  } catch (err) {
    return { configured, connected: null, provider: "CST WA Gateway",
      message: err instanceof Error ? err.message : "Gagal memeriksa perangkat Tenant POS" };
  }
}

export async function verifyCstWaInboundEvent(
  eventId: string,
  incomingPayload: unknown,
): Promise<boolean> {
  if (!eventId || !isCstWaGatewayConfigured()) return false;

  try {
    const res = await gatewayFetch(`/v1/inbound-events/${encodeURIComponent(eventId)}`, {
      method: "GET",
    });
    if (!res.ok) return false;
    const data = (await res.json()) as Record<string, unknown>;
    return JSON.stringify(data["payload"]) === JSON.stringify(incomingPayload);
  } catch (err) {
    logger.warn({ err, eventId }, "[wa-gateway] verifikasi inbound event gagal");
    return false;
  }
}
