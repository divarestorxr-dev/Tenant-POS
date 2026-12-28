import { pgTable, text, integer, timestamp } from "drizzle-orm/pg-core";
import { usersTable } from "./users";

// Alert destination only. Never consulted by Passport, login OTP, or tenant authentication.
export const ownerNotificationContacts = pgTable("owner_notification_contacts", {
  userId: text("user_id").primaryKey().references(() => usersTable.id, { onDelete: "cascade" }),
  verifiedPhone: text("verified_phone"),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  pendingPhone: text("pending_phone"),
  challengeId: text("challenge_id"),
  challengeDigest: text("challenge_digest"),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  deliveryState: text("delivery_state"),
  attempts: integer("attempts").notNull().default(0),
  lastRequestedAt: timestamp("last_requested_at", { withTimezone: true }),
  windowStart: timestamp("window_start", { withTimezone: true }),
  requestCount: integer("request_count").notNull().default(0),
});
