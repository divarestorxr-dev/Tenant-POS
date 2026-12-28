/**
 * Browser links cannot send x-site-id. Scope only same-origin private
 * Storage links to the owning record's site; the API still authorizes access.
 * Never persist this view-only query parameter in the document reference.
 */
export function privateStorageUrlForSite(url: string, siteId: number | null | undefined): string {
  if (!Number.isInteger(siteId) || !siteId || siteId < 1) return url;
  if (!url.startsWith("/api/storage/private/")) return url;
  try {
    const parsed = new URL(url, "https://storage.invalid");
    if (parsed.origin !== "https://storage.invalid" ||
        !["/api/storage/private/contract-docs", "/api/storage/private/expense-receipts"].includes(parsed.pathname)) {
      return url;
    }
    parsed.searchParams.set("siteId", String(siteId));
    return parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return url;
  }
}
