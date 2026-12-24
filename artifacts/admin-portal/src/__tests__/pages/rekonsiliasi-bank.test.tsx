import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, waitFor, fireEvent } from "@testing-library/react";
import { renderWithProviders, withUser } from "@/test/render-utils";
import RekonsiliasiBank from "@/pages/rekonsiliasi-bank";

vi.mock("@/contexts/site-context", () => ({
  useSite: () => ({ activeSite: { id: 1, code: "TOD_M1_BANDARA", companyName: "QA company" } }),
}));

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
beforeEach(() => { toast.mockClear(); });

const response = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
} as Response);

function mockReads(mutations: unknown, status = 200, kpiStatus = 200) {
  vi.mocked(global.fetch).mockImplementation(async (url) => {
    const path = String(url);
    if (path.includes("/mutations")) return response(mutations, status);
    if (path.includes("/kpi")) return response(kpiStatus === 200
      ? { mutations: { total: 7, unmatched: 7, matched: 0, approved: 0, rejected: 0, duplicateNeedReview: 0 } }
      : { error: "Pilih company yang valid" }, kpiStatus);
    if (path.includes("/info")) return response({ serviceAccountEmail: "(tidak tersedia)" });
    if (path.includes("/sync-config")) return response({ enabled: false, backgroundMode: "on-demand", spreadsheetId: "", sheetName: "" });
    throw new Error("Unexpected request: " + path);
  });
}

describe("Rekonsiliasi Bank", () => {
  it("warns about partial matching failure even when the imported rows were committed", async () => {
    mockReads([]);
    const readMock = vi.mocked(global.fetch).getMockImplementation()!;
    vi.mocked(global.fetch).mockImplementation(async (url, options) => {
      if (String(url).includes("/sync-now")) {
        return response({ success: false, newRows: 3, totalRows: 3, skipped: 0, autoMatched: 2, matchingFailed: 1,
          error: "3 baris baru tersimpan; pencocokan 1 mutasi gagal." });
      }
      return readMock(url, options);
    });
    const { queryClient } = renderWithProviders(<RekonsiliasiBank />, { user: withUser() });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    await screen.findByText("Belum ada mutasi bank.");
    fireEvent.click(screen.getByRole("button", { name: "Sinkron dari Sheet Sekarang" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: "Sinkronisasi belum selesai",
      description: "3 baris baru tersimpan; pencocokan 1 mutasi gagal.",
      variant: "destructive",
    })));
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Sinkronisasi berhasil" }));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["bank-mutations"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["bank-rekon-sync-config"] });
  });
  it("shows a recoverable error on HTTP failure rather than trying to map an error object", async () => {
    mockReads({ error: "Pilih company yang valid" }, 400, 400);
    renderWithProviders(<RekonsiliasiBank />, {user: withUser()});
    await screen.findByText(/Gagal memuat mutasi bank/);
    await screen.findByText(/Gagal memuat ringkasan mutasi bank/);
    expect(screen.getByRole("heading", {name: /Rekonsiliasi Bank/})).toBeInTheDocument();
    expect(screen.queryByText("Belum ada mutasi bank.")).not.toBeInTheDocument();
  });
  it("rejects a malformed successful mutation response", async () => {
    mockReads({ rows: [] });
    renderWithProviders(<RekonsiliasiBank />, {user: withUser()});
    await screen.findByText(/Gagal memuat mutasi bank/);
    expect(screen.queryByText("Belum ada mutasi bank.")).not.toBeInTheDocument();
  });
  it("renders the real empty state for an empty list", async () => {
    mockReads([]);
    renderWithProviders(<RekonsiliasiBank />, {user: withUser()});
    await screen.findByText("Belum ada mutasi bank.");
    expect(screen.queryByText(/Gagal memuat mutasi bank/)).not.toBeInTheDocument();
  });
  it("renders actual data from a successful list", async () => {
    mockReads([{ id: 1, transactionDate: "2026-12-01", description: "Mutasi QA", amount: "1000", direction: "IN", status: "unmatched", providerName: null }]);
    renderWithProviders(<RekonsiliasiBank />, {user: withUser()});
    await screen.findByText("Mutasi QA");
    await waitFor(() => expect(screen.getByText("Menampilkan 1 mutasi (maks 500)")).toBeInTheDocument());
  });
});
