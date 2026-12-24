export type Receipt = { id: string; status: string; createdAt: Date };
const HOUR = 3600000;

/** A sustained absence of delivery receipts. This is not proof that a recipient blocked the sender. */
export function detectUndeliveredBilling(receipts: Receipt[], now = new Date()): { kind: "no_delivery_receipt"; episode: string; count: number } | null {
  const unique = new Map<string, Receipt>();
  for (const row of [...receipts].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())) {
    if (!unique.has(row.id)) unique.set(row.id, row);
  }
  const streak: Receipt[] = [];
  for (const row of unique.values()) {
    if (row.status === "delivered" || row.status === "read") break;
    if (row.status !== "sent") break;
    if (now.getTime() - row.createdAt.getTime() < 24 * HOUR) continue;
    streak.push(row);
  }
  const oldest = streak.at(-1);
  if (streak.length < 3 || !oldest || now.getTime() - oldest.createdAt.getTime() < 72 * HOUR) return null;
  return { kind: "no_delivery_receipt", episode: oldest.id, count: streak.length };
}
