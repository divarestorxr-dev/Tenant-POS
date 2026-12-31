import { pgTable, text, integer, jsonb, timestamp } from "drizzle-orm/pg-core";
import { tenantInvoicesTable } from "./tenant-invoices";

export const scheduledAdminOutboxTable = pgTable("scheduled_admin_wa_outbox", {
  key: text("event_key").primaryKey(),
  invoiceId: integer("invoice_id").notNull().references(() => tenantInvoicesTable.id, { onDelete: "cascade" }),
  groupJid: text("group_jid").notNull(),
  payload: jsonb("payload"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  messageAt: timestamp("message_at", { withTimezone: true }),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }),
});
