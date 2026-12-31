import { describe, expect, it } from "vitest";
import { dbConfig, pool, runScheduledAdminWaOutboxMigration } from "@workspace/db";

describe("0094 scheduled admin outbox scoped migration", () => {
  it("verifies the installed migration twice without changing unrelated ledger entries", async () => {
    const before = await pool.query("SELECT name, applied_at FROM public.schema_migrations ORDER BY name");
    expect(before.rows.some((row) => row.name === "0094_scheduled_admin_wa_outbox")).toBe(true);
    await runScheduledAdminWaOutboxMigration();
    await runScheduledAdminWaOutboxMigration();
    const after = await pool.query("SELECT name, applied_at FROM public.schema_migrations ORDER BY name");
    expect(after.rows).toEqual(before.rows);
  });
  it.skipIf(process.env.GITHUB_ACTIONS !== "true")("applies only the missing 0094 ledger entry in the disposable CI database", async () => {
    // Never mutate a ledger outside the explicit GitHub loopback test fixture.
    expect(process.env.NODE_ENV).toBe("test");
    expect(dbConfig.host).toBe("127.0.0.1");
    expect(Number(dbConfig.port)).toBe(65432);
    expect((await pool.query("SELECT current_database() AS name")).rows[0]?.name).toBe("ci");
    const name = "0094_scheduled_admin_wa_outbox";
    const before = await pool.query("SELECT name, applied_at FROM public.schema_migrations WHERE name <> $1 ORDER BY name", [name]);
    await pool.query("DELETE FROM public.schema_migrations WHERE name = $1", [name]);
    try {
      await runScheduledAdminWaOutboxMigration();
      const applied = await pool.query("SELECT name FROM public.schema_migrations WHERE name = $1", [name]);
      expect(applied.rows).toEqual([{ name }]);
      const after = await pool.query("SELECT name, applied_at FROM public.schema_migrations WHERE name <> $1 ORDER BY name", [name]);
      expect(after.rows).toEqual(before.rows);
    } finally {
      // Restore only the target entry if the assertion stopped before completion.
      await runScheduledAdminWaOutboxMigration();
    }
  });
});
