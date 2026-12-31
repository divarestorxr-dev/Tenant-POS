import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runUsersIdTextMigration: vi.fn(),
  runMigrations: vi.fn(),
  runScheduledAdminWaOutboxMigration: vi.fn(),
  poolQuery: vi.fn(),
  startOverdueScheduler: vi.fn(),
  startSheetSyncScheduler: vi.fn(),
  listen: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
  loggerInfo: vi.fn(),
}));

vi.mock("@workspace/db", () => ({
  runUsersIdTextMigration: mocks.runUsersIdTextMigration,
  runMigrations: mocks.runMigrations,
  runScheduledAdminWaOutboxMigration: mocks.runScheduledAdminWaOutboxMigration,
  pool: {
    query: mocks.poolQuery,
  },
}));

vi.mock("../app", () => ({
  default: {
    listen: mocks.listen,
  },
}));

vi.mock("../lib/config", () => ({
  config: { port: 0 },
}));

vi.mock("../lib/logger", () => ({
  logger: {
    warn: mocks.loggerWarn,
    error: mocks.loggerError,
    info: mocks.loggerInfo,
  },
}));

vi.mock("../lib/overdue-scheduler", () => ({
  startOverdueScheduler: mocks.startOverdueScheduler,
}));

vi.mock("../lib/sheet-sync-scheduler", () => ({
  startSheetSyncScheduler: mocks.startSheetSyncScheduler,
}));

import { runMigrationsAndScheduler } from "../index";

describe("startup migration failure smoke", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.runUsersIdTextMigration.mockResolvedValue(undefined);
    mocks.runMigrations.mockResolvedValue(undefined);
    mocks.runScheduledAdminWaOutboxMigration.mockResolvedValue(undefined);
    mocks.poolQuery.mockResolvedValue({ rows: [{ ok: 1 }] });
  });

  afterEach(() => vi.unstubAllEnvs());

  it("selects only migration 0094 on explicitly enabled startup", async () => {
    vi.stubEnv("RUN_SCHEDULED_ADMIN_WA_OUTBOX_MIGRATION_ON_STARTUP", "true");
    vi.stubEnv("RUN_DB_MIGRATIONS_ON_STARTUP", "false");
    await runMigrationsAndScheduler();
    expect(mocks.runScheduledAdminWaOutboxMigration).toHaveBeenCalledTimes(1);
    expect(mocks.runUsersIdTextMigration).not.toHaveBeenCalled();
    expect(mocks.runMigrations).not.toHaveBeenCalled();
    expect(mocks.startOverdueScheduler).toHaveBeenCalledTimes(1);
  });

  it("rejects combined migration modes before any migration or worker", async () => {
    vi.stubEnv("RUN_SCHEDULED_ADMIN_WA_OUTBOX_MIGRATION_ON_STARTUP", "true");
    vi.stubEnv("RUN_DB_MIGRATIONS_ON_STARTUP", "true");
    await expect(runMigrationsAndScheduler()).rejects.toThrow("Conflicting migration modes");
    expect(mocks.runScheduledAdminWaOutboxMigration).not.toHaveBeenCalled();
    expect(mocks.runMigrations).not.toHaveBeenCalled();
    expect(mocks.startOverdueScheduler).not.toHaveBeenCalled();
  });

  it("does not start workers or fall through to generic migration on 0094 failure", async () => {
    vi.stubEnv("RUN_SCHEDULED_ADMIN_WA_OUTBOX_MIGRATION_ON_STARTUP", "true");
    vi.stubEnv("RUN_DB_MIGRATIONS_ON_STARTUP", "false");
    mocks.runScheduledAdminWaOutboxMigration.mockRejectedValueOnce(new Error("forced targeted failure"));
    await expect(runMigrationsAndScheduler()).rejects.toThrow("forced targeted failure");
    expect(mocks.runMigrations).not.toHaveBeenCalled();
    expect(mocks.startOverdueScheduler).not.toHaveBeenCalled();
  });

  it("tetap menyalakan scheduler overdue dan sheet sync saat users-id migration gagal", async () => {
    mocks.runUsersIdTextMigration.mockRejectedValueOnce(new Error("forced users-id migration failure"));

    await runMigrationsAndScheduler();

    expect(mocks.runUsersIdTextMigration).toHaveBeenCalledTimes(1);
    expect(mocks.runMigrations).not.toHaveBeenCalled();
    expect(mocks.startOverdueScheduler).toHaveBeenCalledTimes(1);
    expect(mocks.startSheetSyncScheduler).toHaveBeenCalledTimes(1);
  });

  it("tetap menyalakan scheduler overdue dan sheet sync saat migrasi utama gagal", async () => {
    mocks.runMigrations.mockRejectedValueOnce(new Error("forced migration failure"));

    await runMigrationsAndScheduler();

    expect(mocks.runUsersIdTextMigration).toHaveBeenCalledTimes(1);
    expect(mocks.runMigrations).toHaveBeenCalledTimes(1);
    expect(mocks.startOverdueScheduler).toHaveBeenCalledTimes(1);
    expect(mocks.startSheetSyncScheduler).toHaveBeenCalledTimes(1);
  });

  it("tidak menyalakan background scheduler bila database probe gagal", async () => {
    mocks.poolQuery.mockRejectedValueOnce(new Error("forced database probe failure"));

    await runMigrationsAndScheduler();

    expect(mocks.poolQuery).toHaveBeenCalledTimes(1);
    expect(mocks.startOverdueScheduler).not.toHaveBeenCalled();
    expect(mocks.startSheetSyncScheduler).not.toHaveBeenCalled();
    expect(mocks.loggerError).toHaveBeenCalled();
  });
});
