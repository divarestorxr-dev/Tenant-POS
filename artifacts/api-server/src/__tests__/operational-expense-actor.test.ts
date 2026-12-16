import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@workspace/db";
import { operationalExpensesTable, usersTable } from "@workspace/db/schema";
import { makeAuthAgent } from "./helpers/agent";
import { getSportSiteId } from "./helpers/factory";

let owner: Awaited<ReturnType<typeof makeAuthAgent>>;
let site: number;
const created: number[] = [];

beforeAll(async () => {
  site = await getSportSiteId();
  owner = await makeAuthAgent("owner");
});
afterAll(async () => {
  for (const id of created) {
    await db.delete(operationalExpensesTable).where(eq(operationalExpensesTable.id, id));
  }
});

describe("operational expense creator identity", () => {
  it("persists the internal user ID, not the provider subject, through an authenticated POST", async () => {
    const me = await owner.get("/api/auth/me");
    expect(me.status).toBe(200);
    expect(me.body.dbId).toBeTruthy();
    expect(me.body.id).not.toBe(me.body.dbId);
    const [actor] = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.id, me.body.dbId));
    expect(actor?.id).toBe(me.body.dbId);
    const r = await owner.post("/api/operational-expenses").set("x-site-id", String(site)).send({
      siteId: site,
      amount: 50000,
      paymentMethod: "cash",
      coaCode: "QA-EXPENSE",
      description: "[TEST] operational expense actor identity",
      // No journal side effects: coaName and coaAccountType intentionally omitted.
    });
    if (r.status === 201 && r.body.data?.id) created.push(r.body.data.id);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.createdBy).toBe(actor.id);
    expect(r.body.data.siteId).toBe(site);
    const [saved] = await db.select().from(operationalExpensesTable).where(eq(operationalExpensesTable.id, r.body.data.id));
    expect(saved.createdBy).toBe(actor.id);
    expect(Number(saved.amount)).toBe(50000);
  });
});
