import { eq, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

/** siteContext grants scope 0 only to an authenticated Owner selecting ALL. */
export function siteScope(column: AnyPgColumn, siteId: number): SQL | undefined {
  if (siteId === 0) return undefined;
  return isConcreteSite(siteId) ? eq(column, siteId) : sql`false`;
}

export function isConcreteSite(siteId: unknown): siteId is number {
  return typeof siteId === "number" && Number.isSafeInteger(siteId) && siteId > 0 && siteId <= 2147483647;
}

export function newRecordSite(scope: number, requested: unknown): number | null {
  if (isConcreteSite(scope)) return scope;
  if (scope === 0 && isConcreteSite(requested)) return requested;
  return null;
}

/** Existing records cannot be transferred to another site through CRUD. */
export function retainsRecordSite(existing: number | null, requested: unknown): boolean {
  return requested === undefined || requested === existing;
}

export function matchingTenantSite(tenantSite: unknown, recordSite: unknown): boolean {
  return isConcreteSite(tenantSite) && tenantSite === recordSite;
}

export function parseTenantIds(raw: unknown): number[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const ids = raw.map(value => {
    if (typeof value === "number") return value;
    if (typeof value === "string" && /^[0-9]+$/.test(value)) return Number(value);
    return NaN;
  });
  if (!ids.every(id => Number.isSafeInteger(id) && id > 0 && id <= 2147483647)) return null;
  return [...new Set(ids)];
}
