import { db } from "@workspace/db";
import { companiesTable, mallSitesTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";

/** Company identity is derived from the existing master site; no fallback to caller input. */
export async function getSiteCompanyMapping(siteId: number) {
  const [site] = await db
    .select({ siteId: mallSitesTable.id, companyId: companiesTable.id })
    .from(mallSitesTable)
    .leftJoin(companiesTable, eq(companiesTable.id, mallSitesTable.companyId))
    .where(eq(mallSitesTable.id, siteId))
    .limit(1);
  return site ?? null;
}

/** Ordinary edits preserve stored company identity, including legacy nulls. */
export function retainsRecordCompany(existing: number | null, requested?: number | null): boolean {
  return requested == null || requested === existing;
}
