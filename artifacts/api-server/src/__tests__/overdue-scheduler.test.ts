import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { db } from "@workspace/db";
import { tenantInvoicesTable, waLogsTable, scheduledAdminOutboxTable } from "@workspace/db/schema";
import { eq, inArray } from "drizzle-orm";
import { createTenant, createTestInvoice, cleanupTestData } from "./helpers/factory";

vi.mock("../lib/whatsapp", () => ({
  sendInvoiceNotification: vi.fn().mockResolvedValue({ ok: true, skipped: false }),
  sendOverdueReminder: vi.fn().mockResolvedValue({ ok: true, skipped: false }),
  sendDueReminder: vi.fn().mockResolvedValue({ ok: true, skipped: false }),
  getAdminNotifyPhones: vi.fn().mockResolvedValue([]),
  getSiteCompanyName: vi.fn().mockResolvedValue("Test Company"),
  notifyAdminGroup: vi.fn().mockResolvedValue({ ok: true, skipped: false }),
}));

import { isScheduledWaTime, runInvoiceNotificationCheck, runMonthlyDailyReminderCheck, runOverdueCheck } from "../lib/overdue-scheduler";
import { sendInvoiceNotification, sendDueReminder, sendOverdueReminder, notifyAdminGroup } from "../lib/whatsapp";
import { drainScheduledAdminGroups } from "../lib/scheduled-admin-outbox";

describe("overdue invoice scheduler", () => {
  let tenantIds: number[] = [];

  beforeEach(() => {
    tenantIds = [];
    vi.stubEnv("ADMIN_WA_GROUP", "12036341119221335@g.us");
    vi.clearAllMocks();
    // Keep the test clock on the real Jakarta date used by PostgreSQL.
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jakarta" });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${today}T01:00:00.000Z`));
  });

  afterEach(async () => {
    if (tenantIds.length > 0) {
      await db.delete(waLogsTable).where(inArray(waLogsTable.tenantId, tenantIds)).catch(() => {});
    }
    try {
      await cleanupTestData(tenantIds);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });


  it("defers all scheduled billing WA before 08 WIB without claims, then sends each once", async () => {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jakarta" });
    const dateOffset = (days: number) =>
      new Date(Date.parse(today + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10);
    const tenant = await createTenant({ phone: "6281200000199", status: "active" });
    tenantIds.push(tenant.id);
    const initial = await createTestInvoice(tenant.id, undefined, {
      invoiceNumber: `INV-WINDOW-INITIAL-${today}`,
      periodStart: dateOffset(-1),
      periodEnd: dateOffset(29),
      dueDate: dateOffset(7),
      status: "unpaid",
      outstandingAmount: "100000",
      invoiceNotifiedAt: null,
    });
    const due = await createTestInvoice(tenant.id, undefined, {
      invoiceNumber: `INV-WINDOW-DUE-${today}`,
      periodStart: dateOffset(-2),
      periodEnd: dateOffset(29),
      dueDate: dateOffset(3),
      status: "unpaid",
      outstandingAmount: "100000",
      invoiceNotifiedAt: new Date(dateOffset(-1) + "T01:00:00Z"),
      lastPaymentReminderAt: null,
    });
    const overdue = await createTestInvoice(tenant.id, undefined, {
      invoiceNumber: `INV-WINDOW-OVERDUE-${today}`,
      periodStart: dateOffset(-30),
      periodEnd: dateOffset(-1),
      dueDate: dateOffset(-1),
      status: "unpaid",
      outstandingAmount: "100000",
      invoiceNotifiedAt: new Date(dateOffset(-2) + "T01:00:00Z"),
      lastOverdueReminderAt: null,
    });
    const claims = async () => {
      const rows = await db.select().from(tenantInvoicesTable)
        .where(inArray(tenantInvoicesTable.id, [initial.id, due.id, overdue.id]));
      return rows;
    };
    for (const time of [dateOffset(-1) + "T17:00:00Z", today + "T00:59:59Z"]) {
      vi.setSystemTime(new Date(time));
      expect(await runInvoiceNotificationCheck()).toBe(0);
      expect(await runMonthlyDailyReminderCheck()).toEqual({ h7: 0, h3: 0, h1: 0 });
      expect(await runOverdueCheck()).toBe(0);
    }
    expect(vi.mocked(sendInvoiceNotification)).not.toHaveBeenCalled();
    expect(vi.mocked(sendDueReminder)).not.toHaveBeenCalled();
    expect(vi.mocked(sendOverdueReminder)).not.toHaveBeenCalled();
    expect(vi.mocked(notifyAdminGroup)).not.toHaveBeenCalled();
    const before = await claims();
    expect(before.find(row => row.id === initial.id)?.invoiceNotifiedAt).toBeNull();
    expect(before.find(row => row.id === due.id)?.lastPaymentReminderAt).toBeNull();
    expect(before.find(row => row.id === overdue.id)?.lastOverdueReminderAt).toBeNull();
    expect(before.find(row => row.id === overdue.id)?.status).toBe("unpaid");
    vi.setSystemTime(new Date(today + "T01:00:00Z"));
    for (let run = 0; run < 2; run++) {
      await runInvoiceNotificationCheck();
      await runMonthlyDailyReminderCheck();
      await runOverdueCheck();
    }
    expect(vi.mocked(sendInvoiceNotification).mock.calls.filter(([p]) => p.invoiceNumber === initial.invoiceNumber)).toHaveLength(1);
    expect(vi.mocked(sendDueReminder).mock.calls.filter(([p]) => p.invoiceNumber === due.invoiceNumber)).toHaveLength(1);
    expect(vi.mocked(sendOverdueReminder).mock.calls.filter(([p]) => p.invoiceNumber === overdue.invoiceNumber)).toHaveLength(1);
    for (const invoice of [initial, due, overdue]) {
      expect(vi.mocked(notifyAdminGroup).mock.calls.filter(([p]) => p.invoiceId === invoice.id)).toHaveLength(1);
    }
  });

  it("persists a rollover admin event and drains it once after 08 without clearing tenant claim", async () => {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jakarta" });
    const tenant = await createTenant({ phone: "6281200000198", status: "active" });
    tenantIds.push(tenant.id);
    const invoice = await createTestInvoice(tenant.id, undefined, {
      invoiceNumber: `INV-ADMIN-ROLLOVER-${today}`,
      // Use an already-started period so the real DB CURRENT_DATE eligibility
      // remains true even if the runner is on yesterday's UTC date.
      periodStart: new Date(Date.parse(today + "T00:00:00Z") - 86400000).toISOString().slice(0, 10),
      periodEnd: new Date(Date.parse(today + "T00:00:00Z") + 29 * 86400000).toISOString().slice(0, 10),
      dueDate: today, status: "unpaid", outstandingAmount: "100000", invoiceNotifiedAt: null,
    });
    vi.setSystemTime(new Date(today + "T16:59:59Z"));
    const midnight = new Date(Date.parse(today + "T17:00:00Z"));
    vi.mocked(sendInvoiceNotification).mockImplementation(async (params) => {
      if (params.invoiceNumber === invoice.invoiceNumber) vi.setSystemTime(midnight);
      return { ok: true, pending: true };
    });
    try {
      await runInvoiceNotificationCheck();
      const [queued] = await db.select().from(scheduledAdminOutboxTable).where(eq(scheduledAdminOutboxTable.invoiceId, invoice.id));
      expect(queued?.acceptedAt).toBeNull();
      expect(queued?.payload).toBeTruthy();
      expect(vi.mocked(notifyAdminGroup).mock.calls.filter(([p]) => p.invoiceId === invoice.id)).toHaveLength(0);
      await drainScheduledAdminGroups();
      const [claimed] = await db.select().from(tenantInvoicesTable).where(eq(tenantInvoicesTable.id, invoice.id));
      expect(claimed?.invoiceNotifiedAt).not.toBeNull();
      vi.setSystemTime(new Date(midnight.getTime() + 8 * 3600000));
      await Promise.all([drainScheduledAdminGroups(), drainScheduledAdminGroups()]);
      await drainScheduledAdminGroups();
      expect(vi.mocked(notifyAdminGroup).mock.calls.filter(([p]) => p.invoiceId === invoice.id)).toHaveLength(1);
      const [accepted] = await db.select().from(scheduledAdminOutboxTable).where(eq(scheduledAdminOutboxTable.invoiceId, invoice.id));
      expect(accepted?.acceptedAt).not.toBeNull();
      expect(accepted?.payload).toBeNull();
      expect(vi.mocked(sendInvoiceNotification).mock.calls.filter(([p]) => p.invoiceNumber === invoice.invoiceNumber)).toHaveLength(1);
    } finally {
      vi.mocked(sendInvoiceNotification).mockResolvedValue({ ok: true, skipped: false });
    }
  });

  it("mengirim semua invoice overdue tenant aktif lintas bulan, sekali per hari, dan berhenti setelah lunas", async () => {
    const activeTenant = await createTenant({
      phone: "6281200000001",
      status: "active",
    });
    const inactiveTenant = await createTenant({
      phone: "6281200000002",
      status: "inactive",
    });
    tenantIds.push(activeTenant.id, inactiveTenant.id);

    const eligible = await createTestInvoice(activeTenant.id, undefined, {
      invoiceNumber: `INV-OVERDUE-ELIGIBLE-${Date.now()}`,
      dueDate: "2026-09-01",
      status: "unpaid",
      outstandingAmount: "100000",
    });
    await createTestInvoice(inactiveTenant.id, undefined, {
      invoiceNumber: `INV-OVERDUE-INACTIVE-${Date.now()}`,
      dueDate: "2026-09-01",
      status: "unpaid",
      outstandingAmount: "100000",
    });
    await createTestInvoice(activeTenant.id, undefined, {
      invoiceNumber: `INV-OVERDUE-AUGUST-${Date.now()}`,
      periodStart: "2026-08-01",
      periodEnd: "2026-08-31",
      dueDate: "2026-08-31",
      status: "unpaid",
      outstandingAmount: "100000",
    });
    await createTestInvoice(activeTenant.id, undefined, {
      invoiceNumber: `INV-OVERDUE-PAID-${Date.now()}`,
      dueDate: "2026-09-01",
      status: "paid",
      paidAmount: "100000",
      outstandingAmount: "0",
    });
    await createTestInvoice(activeTenant.id, undefined, {
      invoiceNumber: `INV-OVERDUE-ZERO-${Date.now()}`,
      dueDate: "2026-09-01",
      status: "overdue",
      outstandingAmount: "0",
    });

    const firstRun = await runOverdueCheck();
    const sendMock = vi.mocked(sendOverdueReminder);
    const eligibleCalls = () =>
      sendMock.mock.calls.filter(([params]) => params.invoiceNumber === eligible.invoiceNumber);

    expect(firstRun).toBeGreaterThanOrEqual(1);
    expect(eligibleCalls()).toHaveLength(1);
    expect(sendMock.mock.calls.some(([params]) => params.invoiceNumber?.includes("INACTIVE"))).toBe(false);
    expect(sendMock.mock.calls.some(([params]) => params.invoiceNumber?.includes("AUGUST"))).toBe(true);
    expect(sendMock.mock.calls.some(([params]) => params.invoiceNumber?.includes("PAID"))).toBe(false);
    expect(sendMock.mock.calls.some(([params]) => params.invoiceNumber?.includes("ZERO"))).toBe(false);

    const deliveryLogs = await db
      .select()
      .from(waLogsTable)
      .where(eq(waLogsTable.invoiceId, eligible.id));
    expect(
      deliveryLogs.some(
        (row) => row.messageType === "overdue_reminder" && row.status === "accepted",
      ),
    ).toBe(true);

    // Menjalankan scheduler lagi pada hari yang sama tidak boleh mengirim invoice target dua kali.
    await runOverdueCheck();
    expect(eligibleCalls()).toHaveLength(1);

    // Setelah saldo menjadi lunas, invoice tidak boleh dikirim lagi meskipun claim hariannya dihapus.
    await db
      .update(tenantInvoicesTable)
      .set({
        status: "paid",
        paidAmount: "100000",
        outstandingAmount: "0",
        lastOverdueReminderAt: null,
      })
      .where(eq(tenantInvoicesTable.id, eligible.id));

    await runOverdueCheck();
    expect(eligibleCalls()).toHaveLength(1);
  });

  it("mempertahankan claim dan menghitung queued sekali saat CST WA Gateway queued", async () => {
    const tenant = await createTenant({
      phone: "6281200000099",
      status: "active",
    });
    tenantIds.push(tenant.id);

    const invoice = await createTestInvoice(tenant.id, undefined, {
      invoiceNumber: `INV-OVERDUE-PENDING-${Date.now()}`,
      periodStart: "2026-09-01",
      periodEnd: "2026-09-30",
      dueDate: "2026-09-01",
      status: "unpaid",
      outstandingAmount: "100000",
      lastOverdueReminderAt: null,
    });

    vi.mocked(sendOverdueReminder).mockResolvedValueOnce({
      ok: true,
      skipped: false,
      pending: true,
    });

    const sent = await runOverdueCheck();
    expect(sent).toBeGreaterThanOrEqual(1);

    const [updated] = await db
      .select()
      .from(tenantInvoicesTable)
      .where(eq(tenantInvoicesTable.id, invoice.id));
    expect(updated?.lastOverdueReminderAt).not.toBeNull();

    // Queued provider response tetap diklaim sebagai percobaan hari ini supaya
    // scheduler tidak mengirim ulang invoice yang sama berkali-kali.
    await runOverdueCheck();
    const pendingCalls = vi.mocked(sendOverdueReminder).mock.calls.filter(
      ([params]) => params.invoiceNumber === invoice.invoiceNumber,
    );
    expect(pendingCalls).toHaveLength(1);

    const deliveryLogs = await db
      .select()
      .from(waLogsTable)
      .where(eq(waLogsTable.invoiceId, invoice.id));
    expect(
      deliveryLogs.some(
        (row) =>
          row.messageType === "overdue_reminder" &&
          row.status === "queued" &&
          row.errorMessage === "CST WA Gateway queued",
      ),
    ).toBe(true);
  });
});

describe("daily reminder periode aktif", () => {
  let tenantIds: number[] = [];

  beforeEach(() => {
    tenantIds = [];
    vi.stubEnv("ADMIN_WA_GROUP", "12036341119221335@g.us");
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-24T01:00:00.000Z"));
  });

  afterEach(async () => {
    if (tenantIds.length > 0) {
      await db.delete(waLogsTable).where(inArray(waLogsTable.tenantId, tenantIds)).catch(() => {});
    }
    try { await cleanupTestData(tenantIds); } finally { vi.useRealTimers(); vi.unstubAllEnvs(); }
  });

  it("mengirim reminder harian sebelum jatuh tempo dan tidak dobel di hari yang sama", async () => {
    const tenant = await createTenant({
      phone: "6281200000011",
      status: "active",
    });
    tenantIds.push(tenant.id);

    const invoice = await createTestInvoice(tenant.id, undefined, {
      invoiceNumber: `INV-DUE-H3-${Date.now()}`,
      periodStart: "2026-09-24",
      periodEnd: "2026-10-23",
      dueDate: "2026-09-27",
      status: "unpaid",
      outstandingAmount: "100000",
      lastPaymentReminderAt: null,
      invoiceNotifiedAt: new Date("2026-09-23T01:00:00.000Z"),
    });

    const first = await runMonthlyDailyReminderCheck();
    const sendMock = vi.mocked(sendDueReminder);
    const calls = () =>
      sendMock.mock.calls.filter(([params]) => params.invoiceNumber === invoice.invoiceNumber);

    expect(first.h3).toBeGreaterThanOrEqual(1);
    expect(calls()).toHaveLength(1);
    expect(calls()[0]?.[0].daysUntilDue).toBe(3);

    await runMonthlyDailyReminderCheck();
    expect(calls()).toHaveLength(1);
  });

  it("mempertahankan claim reminder harian saat CST WA Gateway queued agar tidak dobel", async () => {
    const tenant = await createTenant({
      phone: "6281200000012",
      status: "active",
    });
    tenantIds.push(tenant.id);

    const invoice = await createTestInvoice(tenant.id, undefined, {
      invoiceNumber: `INV-DUE-H3-PENDING-${Date.now()}`,
      periodStart: "2026-09-24",
      periodEnd: "2026-10-23",
      dueDate: "2026-09-27",
      status: "unpaid",
      outstandingAmount: "100000",
      lastPaymentReminderAt: null,
      invoiceNotifiedAt: new Date("2026-09-23T01:00:00.000Z"),
    });

    vi.mocked(sendDueReminder).mockResolvedValueOnce({
      ok: true,
      skipped: false,
      pending: true,
    });

    const result = await runMonthlyDailyReminderCheck();
    expect(result.h3).toBeGreaterThanOrEqual(1);

    const [updated] = await db
      .select()
      .from(tenantInvoicesTable)
      .where(eq(tenantInvoicesTable.id, invoice.id));
    expect(updated?.lastPaymentReminderAt).not.toBeNull();

    await runMonthlyDailyReminderCheck();
    const pendingCalls = vi.mocked(sendDueReminder).mock.calls.filter(
      ([params]) => params.invoiceNumber === invoice.invoiceNumber,
    );
    expect(pendingCalls).toHaveLength(1);

    const deliveryLogs = await db
      .select()
      .from(waLogsTable)
      .where(eq(waLogsTable.invoiceId, invoice.id));
    expect(
      deliveryLogs.some(
        (row) =>
          row.messageType === "due_reminder" &&
          row.status === "queued" &&
          row.errorMessage === "CST WA Gateway queued",
      ),
    ).toBe(true);
  });

  it("tidak mengirim reminder sebelum period_start", async () => {
    const tenant = await createTenant({
      phone: "6281200000013",
      status: "active",
    });
    tenantIds.push(tenant.id);

    const invoice = await createTestInvoice(tenant.id, undefined, {
      invoiceNumber: `INV-FUTURE-${Date.now()}`,
      periodStart: "2026-10-01",
      periodEnd: "2026-10-31",
      dueDate: "2026-10-10",
      status: "unpaid",
      outstandingAmount: "100000",
      invoiceNotifiedAt: null,
      lastPaymentReminderAt: null,
    });

    await runMonthlyDailyReminderCheck();
    const calls = vi.mocked(sendDueReminder).mock.calls.filter(
      ([params]) => params.invoiceNumber === invoice.invoiceNumber,
    );
    expect(calls).toHaveLength(0);
  });

  it("tidak mengirim reminder kedua pada hari tagihan awal baru dikirim", async () => {
    const tenant = await createTenant({
      phone: "6281200000014",
      status: "active",
    });
    tenantIds.push(tenant.id);

    const invoice = await createTestInvoice(tenant.id, undefined, {
      invoiceNumber: `INV-FIRST-DAY-${Date.now()}`,
      periodStart: "2026-09-24",
      periodEnd: "2026-10-23",
      dueDate: "2026-09-30",
      status: "unpaid",
      outstandingAmount: "100000",
      invoiceNotifiedAt: new Date("2026-09-24T01:00:00.000Z"),
      lastPaymentReminderAt: null,
    });

    await runMonthlyDailyReminderCheck();
    const calls = vi.mocked(sendDueReminder).mock.calls.filter(
      ([params]) => params.invoiceNumber === invoice.invoiceNumber,
    );
    expect(calls).toHaveLength(0);
  });

});

describe("overdue scheduler daily window guard", () => {
  it("uses Jakarta midnight and 08:00 boundaries independent of host timezone", () => {
    expect(isScheduledWaTime(new Date("2026-12-31T16:59:59Z"))).toBe(true);
    expect(isScheduledWaTime(new Date("2026-12-31T17:00:00Z"))).toBe(false);
    expect(isScheduledWaTime(new Date("2027-01-01T00:59:59Z"))).toBe(false);
    expect(isScheduledWaTime(new Date("2027-01-01T01:00:00Z"))).toBe(true);
  });

  beforeEach(() => {
    vi.stubEnv("TENANT_POS_BACKGROUND_MODE", "scheduled");
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.doUnmock("@workspace/db");
    vi.resetModules();
    vi.unstubAllEnvs();
  });

  it("never sends at midnight via startup, timer or manual scheduler blast", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-31T17:00:00.000Z")); // 00:00 WIB, 1 Jan 2027
    const execute = vi.fn().mockResolvedValue({ rows: [] });
    const select = vi.fn(() => {
      const chain: any = {};
      chain.from = vi.fn(() => chain);
      chain.innerJoin = vi.fn(() => chain);
      chain.where = vi.fn().mockResolvedValue([]);
      return chain;
    });
    const update = vi.fn();
    vi.resetModules();
    vi.doMock("@workspace/db", async () => {
      const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
      return { ...actual, db: { execute, select, update } };
    });
    const scheduler = await import("../lib/overdue-scheduler");
    vi.clearAllMocks();
    scheduler.startOverdueScheduler();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(scheduler.getBlastHistory()).toHaveLength(0);
    await scheduler.runManualBlast("pre-08 regression");
    expect(update).not.toHaveBeenCalled();
    expect(vi.mocked(sendInvoiceNotification)).not.toHaveBeenCalled();
    expect(vi.mocked(sendDueReminder)).not.toHaveBeenCalled();
    expect(vi.mocked(sendOverdueReminder)).not.toHaveBeenCalled();
    expect(vi.mocked(notifyAdminGroup)).not.toHaveBeenCalled();
  });

  it("menjalankan catch-up sekali saat app restart setelah 08:00 WIB", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-26T09:30:00.000Z")); // 16:30 WIB

    const execute = vi.fn().mockResolvedValue({ rows: [] });
    const select = vi.fn(() => {
      const chain: any = {};
      chain.from = vi.fn(() => chain);
      chain.innerJoin = vi.fn(() => chain);
      chain.where = vi.fn().mockResolvedValue([]);
      return chain;
    });

    vi.resetModules();
    vi.doMock("@workspace/db", async () => {
      const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
      return {
        ...actual,
        db: {
          execute,
          select,
        },
      };
    });

    const scheduler = await import("../lib/overdue-scheduler");
    scheduler.startOverdueScheduler();

    // Jika service melewatkan 08:00 karena restart/downtime, startup tetap
    // menjalankan catch-up. Claim per invoice/reminder mencegah duplikasi.
    await vi.advanceTimersByTimeAsync(30_000);
    const catchups = scheduler.getBlastHistory().filter(
      (run) => run.label === "startup catch-up after 08:00 WIB",
    );
    expect(catchups).toHaveLength(1);
  });

  it("hanya menjalankan satu blast pada window UTC yang sama dan boleh jalan lagi pada window berikutnya", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-20T01:00:00.000Z"));

    const execute = vi.fn().mockResolvedValue({ rows: [] });
    const select = vi.fn(() => {
      const chain: any = {};
      chain.from = vi.fn(() => chain);
      chain.innerJoin = vi.fn(() => chain);
      chain.where = vi.fn().mockResolvedValue([]);
      return chain;
    });

    vi.resetModules();
    vi.doMock("@workspace/db", async () => {
      const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
      return {
        ...actual,
        db: {
          execute,
          select,
        },
      };
    });

    const scheduler = await import("../lib/overdue-scheduler");
    scheduler.startOverdueScheduler();

    // Tick pertama di 01:05 UTC memulai blast untuk window 2026-09-20-01.
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(
      scheduler.getBlastHistory().filter((run) => run.label === "cron 1:00 UTC"),
    ).toHaveLength(1);

    // Tick kedua masih pada jam UTC yang sama; tidak boleh blast lagi.
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(
      scheduler.getBlastHistory().filter((run) => run.label === "cron 1:00 UTC"),
    ).toHaveLength(1);

    // Pindah ke window hari berikutnya pada jam UTC yang sama.
    vi.setSystemTime(new Date("2026-09-21T01:00:00.000Z"));
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(
      scheduler.getBlastHistory().filter((run) => run.label === "cron 1:00 UTC"),
    ).toHaveLength(2);
  });
});
