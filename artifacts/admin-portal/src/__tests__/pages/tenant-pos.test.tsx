import React from "react";
import { describe, it, expect, vi } from "vitest";
import { screen, fireEvent, within } from "@testing-library/react";
import { renderWithProviders, withUser } from "@/test/render-utils";
import TenantPos from "@/pages/tenant-pos";

vi.mock("@/contexts/site-context", () => ({
  ALL_SITES_SENTINEL: { id: 0, code: "ALL" },
  useSite: () => ({
    activeSiteId: 1,
    activeSite: { id: 1, code: "TOD", name: "TOD M1" },
    sites: [{ id: 1, code: "TOD", name: "TOD M1" }],
    setActiveSite: vi.fn(),
  }),
}));

const base = {
  id: "tenant-1-booking-none", tenantId: 1, bookingId: null, businessName: "Tenant Tanpa Booth",
  ownerName: "Owner QA", email: null, phone: null, category: null, boothNumber: "", areaName: "QA",
  startDate: null, endDate: null, totalAmount: 0, paidAmount: 0, remainingAmount: 0,
  paymentStatus: "VACANT", bookingStatus: "aktif", dueDate: null, periodLabel: null,
  openInvoiceCount: 0, currentPeriodTotal: 0, currentPeriodPaid: 0, currentPeriodOutstanding: 0,
  priorOutstanding: 0, activeOutstanding: 0, logoUrl: null, tenantStatus: "active", unitStatus: null,
};

function response(data: unknown) {
  return { ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) } as Response;
}

function mockReads() {
  vi.mocked(global.fetch).mockImplementation(async (url) => {
    const path = String(url);
    if (path.includes("/floor-plan")) return response([
      base,
      { ...base, id: "tenant-2-booking-none", tenantId: 2, businessName: "Tenant Booking QA",
        boothNumber: "OLD-01", paymentStatus: "PAID", currentPeriodTotal: 10000, currentPeriodPaid: 10000 },
      { ...base, id: "tenant-3-booking-none", tenantId: 3, businessName: "Tenant Master QA",
        boothNumber: "SC-01", unitStatus: "occupied" },
    ]);
    if (path.includes("/overview")) return response({ totalActiveTenants: 3, unpaidCount: 0, overdueCount: 0, paidTodayAmount: 10000, currentShift: null });
    if (path.includes("/shifts/current")) return response(null);
    if (path.includes("/invoices") || path.includes("/payments")) return response([]);
    if (path.includes("/auth/me")) return response(withUser());
    throw new Error("Unexpected request: " + path);
  });
}

describe("Tenant POS list and unit identity", () => {
  it("shows registered tenant without a booth, never labels it an empty physical unit", async () => {
    mockReads();
    renderWithProviders(<TenantPos />, { user: withUser() });
    await screen.findByText("Daftar Tenant");
    expect(screen.getByText(/Denah fisik tersedia di menu Unit Kantin/)).toBeInTheDocument();
    const card = await screen.findByRole("button", { name: /Tenant Tanpa Booth/ });
    expect(within(card).getByText("Booth belum tercatat")).toBeInTheDocument();
    expect(within(card).getByText("Belum ada tagihan")).toBeInTheDocument();
    expect(screen.getByText("3 entri tenant")).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText(/Cari nama bisnis/), { target: { value: "Tenant Tanpa Booth" } });
    expect(screen.queryByRole("button", { name: /Tenant Master QA/ })).not.toBeInTheDocument();
    fireEvent.click(card);
    expect((await screen.findAllByRole("heading", { name: "Tenant Tanpa Booth" })).length).toBeGreaterThan(0);
    expect(screen.queryByText("Unit Belum Tersewa")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Bayar \(Tunai/ })).not.toBeInTheDocument();
  });

  it("labels unmatched historical codes and retains matched master status and paid tenant balance", async () => {
    mockReads();
    renderWithProviders(<TenantPos />, { user: withUser() });
    const card = await screen.findByRole("button", { name: /Tenant Booking QA/ });
    expect(within(card).getByText("OLD-01 (belum cocok master)")).toBeInTheDocument();
    expect(within(card).getByText("Lunas")).toBeInTheDocument();
    expect(within(card).getByText(/Rp\s?10\.000/)).toBeInTheDocument();
    const matched = screen.getByRole("button", { name: /Tenant Master QA/ });
    expect(within(matched).getByText("SC-01")).toBeInTheDocument();
    expect(within(matched).getByText("Master: Terisi")).toBeInTheDocument();
  });
});
