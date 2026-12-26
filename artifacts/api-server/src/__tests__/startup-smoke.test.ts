import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runUsersIdTextMigration: vi.fn(),
  runMigrations: vi.fn(),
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
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("RUN_DB_MIGRATIONS_ON_STARTUP", undefined);
    mocks.runUsersIdTextMigration.mockResolvedValue(undefined);
    mocks.runMigrations.mockResolvedValue(undefined);
    mocks.poolQuery.mockResolvedValue({ rows: [{ ok: 1 }] });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["development", "false", false],
    ["production", "false", false],
    ["development", "true", true],
    ["production", "true", true],
    ["development", undefined, true],
    ["production", undefined, false],
  ] as const)("migration policy NODE_ENV=%s, flag=%s", async (nodeEnv, flag, shouldRun) => {
    vi.stubEnv("NODE_ENV", nodeEnv);
    vi.stubEnv("RUN_DB_MIGRATIONS_ON_STARTUP", flag);

    await runMigrationsAndScheduler();

    expect(mocks.runUsersIdTextMigration).toHaveBeenCalledTimes(shouldRun ? 1 : 0);
    expect(mocks.runMigrations).toHaveBeenCalledTimes(shouldRun ? 1 : 0);
    expect(mocks.poolQuery).toHaveBeenCalledExactlyOnceWith("select 1 as ok");
    expect(mocks.startOverdueScheduler).toHaveBeenCalledTimes(1);
    expect(mocks.startSheetSyncScheduler).toHaveBeenCalledTimes(1);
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
