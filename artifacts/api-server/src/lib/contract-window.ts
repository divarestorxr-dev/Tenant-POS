import { db } from "@workspace/db";
import { tenantBookingsTable } from "@workspace/db/schema";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { and, eq, ne, lte, gte, or, isNull, inArray, sql } from "drizzle-orm";

export type ContractWindowTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export const ACTIVE_CONTRACT_STATUSES = ["active", "expiring_soon"];
export const ACTIVE_BOOKING_STATUSES = ["aktif", "active", "confirmed"];

export class ContractWindowError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

// Serialize contract-window writers within a location. Acquire before row locks
// and perform validation/readback at READ COMMITTED after acquiring the lock.
// Two-argument advisory lock namespace is scoped to this application database.
export async function lockContractSite(tx: ContractWindowTx, siteId: number) {
  await tx.execute(sql`select pg_advisory_xact_lock(20127602, ${siteId}::integer)`);
}

export async function checkContractOverlap(tx: ContractWindowTx, unitCode: string, startDate: string, endDate: string, siteId: number, excludeId?: number) {
  const [conflict] = await tx.select({ id: tenantBookingsTable.id }).from(tenantBookingsTable).where(and(
    eq(tenantBookingsTable.siteId, siteId),
    eq(tenantBookingsTable.unitCode, unitCode),
    excludeId === undefined ? undefined : ne(tenantBookingsTable.id, excludeId),
    inArray(tenantBookingsTable.contractStatus, ["active", "draft", "expiring_soon"]),
    or(isNull(tenantBookingsTable.startDate), lte(tenantBookingsTable.startDate, endDate)),
    or(isNull(tenantBookingsTable.endDate), gte(tenantBookingsTable.endDate, startDate)),
  )).limit(1);
  return Boolean(conflict);
}

export function isConcreteSite(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
}
export function siteScope(column: AnyPgColumn, siteId: number) {
  return siteId === 0 ? undefined : isConcreteSite(siteId) ? eq(column, siteId) : sql`false`;
}
export function newRecordSite(scope: number, requested: unknown): number | null {
  return isConcreteSite(scope) ? scope : scope === 0 && isConcreteSite(requested) ? requested : null;
}
export function retainsRecordSite(existing: number | null, requested: unknown) {
  return requested === undefined || requested === existing;
}
export function retainsRecordCompany(existing: number | null, requested: unknown) {
  return requested === undefined || requested === existing;
}
export function matchingTenantSite(tenantSite: unknown, recordSite: unknown) {
  return isConcreteSite(tenantSite) && tenantSite === recordSite;
}
