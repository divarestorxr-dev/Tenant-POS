import { db } from "@workspace/db";
import { financePaymentEventsTable } from "@workspace/db/schema";
import { and, eq, ne, or, sql } from "drizzle-orm";
import { logger } from "./logger";

// Historical test records are retained, never eligible for replay or reconciliation.
export const ARCHIVED_TEST_STATUS = "archived_test";

export interface WritePaymentEventInput {
  sourceApp: string;
  ownerApp: string;
  sourceModule: string;
  sourceTable: string;
  sourceId: number;
  ownerCompanyId?: number | null;
  ownerTenantId?: number | null;
  tenantId?: number | null;
  siteId?: number | null;
  invoiceId?: number | null;
  amount: number;
  direction?: string;
  paymentMethod: string;
  paymentReference?: string | null;
  externalOrderId?: string | null;
  paymentStatus: string;
  proofUrl?: string | null;
  bankMutationId?: number | null;
  isReconciled?: boolean;
  reconciledAt?: Date | null;
  metadata?: Record<string, unknown> | null;
}

export async function writePaymentEvent(input: WritePaymentEventInput): Promise<void> {
  try {
    const existing = await db
      .select({ id: financePaymentEventsTable.id, paymentStatus: financePaymentEventsTable.paymentStatus })
      .from(financePaymentEventsTable)
      .where(
        and(
          eq(financePaymentEventsTable.sourceApp, input.sourceApp),
          eq(financePaymentEventsTable.sourceTable, input.sourceTable),
          eq(financePaymentEventsTable.sourceId, input.sourceId),
          or(
            eq(financePaymentEventsTable.paymentStatus, ARCHIVED_TEST_STATUS),
            sql`ABS(${financePaymentEventsTable.amount}::numeric - ${input.amount}) < 1`,
          ),
          eq(financePaymentEventsTable.direction, input.direction ?? "IN"),
        ),
      )
      .orderBy(sql`CASE WHEN ${financePaymentEventsTable.paymentStatus} = ${ARCHIVED_TEST_STATUS} THEN 0 ELSE 1 END`)
      .limit(1);

    if (existing.length > 0) {
      if (existing[0].paymentStatus === ARCHIVED_TEST_STATUS) return;
      await db
        .update(financePaymentEventsTable)
        .set({
          paymentStatus: input.paymentStatus,
          bankMutationId: input.bankMutationId ?? null,
          isReconciled: input.isReconciled ?? false,
          reconciledAt: input.reconciledAt ?? null,
          proofUrl: input.proofUrl ?? null,
          updatedAt: new Date(),
        })
        .where(and(eq(financePaymentEventsTable.id, existing[0].id),
          ne(financePaymentEventsTable.paymentStatus, ARCHIVED_TEST_STATUS)));
      return;
    }

    await db.insert(financePaymentEventsTable).values({
      sourceApp: input.sourceApp,
      ownerApp: input.ownerApp,
      sourceModule: input.sourceModule,
      sourceTable: input.sourceTable,
      sourceId: input.sourceId,
      ownerCompanyId: input.ownerCompanyId ?? null,
      ownerTenantId: input.ownerTenantId ?? null,
      tenantId: input.tenantId ?? null,
      siteId: input.siteId ?? null,
      invoiceId: input.invoiceId ?? null,
      amount: String(input.amount),
      direction: input.direction ?? "IN",
      paymentMethod: input.paymentMethod,
      paymentReference: input.paymentReference ?? null,
      externalOrderId: input.externalOrderId ?? null,
      paymentStatus: input.paymentStatus,
      proofUrl: input.proofUrl ?? null,
      bankMutationId: input.bankMutationId ?? null,
      isReconciled: input.isReconciled ?? false,
      reconciledAt: input.reconciledAt ?? null,
      metadata: input.metadata ?? null,
    });
  } catch (err) {
    logger.error({ err: err }, "[writePaymentEvent] Gagal menulis payment event:");
  }
}

export function normalizePaymentMethod(method: string): string {
  const m = method.toLowerCase();
  if (m === "transfer") return "bank_transfer";
  if (m === "tunai") return "cash";
  return m;
}
