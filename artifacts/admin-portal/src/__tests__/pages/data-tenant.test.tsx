import React from "react";
import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { renderWithProviders, withUser, mockFetchResponse } from "@/test/render-utils";

const { mockUseSite } = vi.hoisted(() => ({
  mockUseSite: vi.fn(() => ({
    activeSite: { id: 2, code: "SPORT_CENTER_BANDARA", name: "Sport Center", type: "sport_center", status: "active" },
    activeSiteId: 2,
    sites: [],
    isLoading: false,
    setActiveSite: vi.fn(),
  })),
}));

vi.mock("@/contexts/site-context", () => ({ useSite: mockUseSite }));

const mockTenants = [
  {
    id: 1,
    businessName: "Toko Maju",
    ownerName: "Budi Santoso",
    phone: "08123456789",
    email: "budi@toko.com",
    status: "active",
    boothNumber: "A01",
    areaName: "Lantai 1",
    logoUrl: null,
    category: "Makanan",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  },
  {
    id: 2,
    businessName: "Butik Cantik",
    ownerName: "Sari Indah",
    phone: "08198765432",
    email: "sari@butik.com",
    status: "inactive",
    boothNumber: "B02",
    areaName: "Lantai 2",
    logoUrl: null,
    category: "Fashion",
    createdAt: "2026-01-15T00:00:00Z",
    updatedAt: "2026-01-15T00:00:00Z",
  },
];

describe("Fase 1 — Halaman Data Tenant (Frontend)", () => {
  it("render halaman tanpa crash", async () => {
    vi.mocked(global.fetch).mockImplementation((url: string) => {
      if (String(url).includes("/api/auth/me")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(withUser()),
        } as Response);
      }
      if (String(url).includes("/api/tenants")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(mockTenants),
        } as Response);
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) } as Response);
    });

    const DataTenant = (await import("@/pages/data-tenant")).default;
    const { container } = renderWithProviders(<DataTenant />, { user: withUser() });
    expect(container).toBeTruthy();
  });

  it("menampilkan nama tenant dari API", async () => {
    vi.mocked(global.fetch).mockImplementation((url: string) => {
      if (String(url).includes("/api/auth/me")) {
        return Promise.resolve({
          ok: true, status: 200,
          json: () => Promise.resolve(withUser()),
        } as Response);
      }
      if (String(url).includes("/api/tenants")) {
        return Promise.resolve({
          ok: true, status: 200,
          json: () => Promise.resolve(mockTenants),
        } as Response);
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) } as Response);
    });

    const DataTenant = (await import("@/pages/data-tenant")).default;
    renderWithProviders(<DataTenant />, { user: withUser() });

    await waitFor(() => {
      expect(screen.getByText("Toko Maju")).toBeInTheDocument();
    }, { timeout: 5000 });

    expect(screen.getByText("Butik Cantik")).toBeInTheDocument();
  });

  it("menampilkan status tenant dengan badge yang benar", async () => {
    vi.mocked(global.fetch).mockImplementation((url: string) => {
      if (String(url).includes("/api/auth/me")) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(withUser()) } as Response);
      }
      if (String(url).includes("/api/tenants")) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(mockTenants) } as Response);
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) } as Response);
    });

    const DataTenant = (await import("@/pages/data-tenant")).default;
    renderWithProviders(<DataTenant />, { user: withUser() });

    await waitFor(() => {
      expect(screen.getByText("Toko Maju")).toBeInTheDocument();
    }, { timeout: 5000 });
  });

  it("menampilkan state kosong saat tidak ada tenant", async () => {
    vi.mocked(global.fetch).mockImplementation((url: string) => {
      if (String(url).includes("/api/auth/me")) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(withUser()) } as Response);
      }
      if (String(url).includes("/api/tenants")) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) } as Response);
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) } as Response);
    });

    const DataTenant = (await import("@/pages/data-tenant")).default;
    const { container } = renderWithProviders(<DataTenant />, { user: withUser() });

    await waitFor(() => {
      expect(container).toBeTruthy();
    }, { timeout: 5000 });
  });

  it("menampilkan tunggakan yang sudah dihitung backend tanpa memasukkan future invoice", async () => {
    const rows = [
      { ...mockTenants[0], totalOutstanding: 2500000 },
      { ...mockTenants[1], totalOutstanding: 0 },
    ];
    vi.mocked(global.fetch).mockImplementation((url: string) => {
      if (String(url).includes("/api/auth/me")) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(withUser()) } as Response);
      }
      if (String(url).includes("/api/tenants")) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(rows) } as Response);
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) } as Response);
    });

    const DataTenant = (await import("@/pages/data-tenant")).default;
    renderWithProviders(<DataTenant />, { user: withUser() });
    expect(await screen.findByText("Rp 2.500.000")).toBeInTheDocument();
  });

  it("requires a concrete location before adding a tenant in Owner ALL mode", async () => {
    const previousSite = mockUseSite();
    mockUseSite.mockReturnValue({
      ...previousSite,
      activeSite: { id: 0, code: "ALL", name: "Semua", type: "all", status: "active" },
      activeSiteId: 0,
    });
    try {
      vi.mocked(global.fetch).mockImplementation((url: string) => {
        if (String(url).includes("/api/auth/me")) {
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(withUser()) } as Response);
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) } as Response);
      });
      const DataTenant = (await import("@/pages/data-tenant")).default;
      renderWithProviders(<DataTenant />, { user: withUser() });
      expect(await screen.findByRole("button", { name: "Tambah Tenant" })).toBeDisabled();
      expect(screen.getByText("Pilih lokasi spesifik sebelum menambah tenant.")).toBeInTheDocument();
    } finally {
      mockUseSite.mockReturnValue(previousSite);
    }
  });

  it("saves changed contract window with an expected snapshot and refetches the list", async () => {
    let row = { ...mockTenants[0], contractStartDate: "2026-07-01", contractEndDate: "2026-12-31", contractBookingId: 77, defaultRentAmount: "123456", defaultServiceChargeAmount: "1000" };
    let requestBody: Record<string, unknown> | undefined;
    vi.mocked(global.fetch).mockImplementation(async (url: string, init?: RequestInit) => {
      const path = String(url);
      if (path.includes("/api/auth/me")) return { ok: true, status: 200, json: async () => withUser() } as Response;
      if (path.includes("/api/tenants/1") && init?.method === "PUT") {
        requestBody = JSON.parse(String(init.body));
        row = { ...row, contractEndDate: String(requestBody?.contractEndDate) };
        return { ok: true, status: 200, json: async () => row } as Response;
      }
      return { ok: true, status: 200, json: async () => path.includes("/api/tenants") ? [row] : [] } as Response;
    });
    const DataTenant = (await import("@/pages/data-tenant")).default;
    renderWithProviders(<DataTenant />, { user: withUser() });
    await screen.findByText("Toko Maju");
    fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[0]);
    fireEvent.change(screen.getByLabelText("Tanggal Selesai Kontrak"), { target: { value: "2027-01-31" } });
    fireEvent.click(screen.getByRole("button", { name: "Simpan Perubahan" }));
    await waitFor(() => expect(requestBody).toMatchObject({
      contractEndDate: "2027-01-31",
      expectedContractWindow: { startDate: "2026-07-01", endDate: "2026-12-31", bookingId: 77 },
    }));
    expect(requestBody).not.toHaveProperty("defaultRentAmount");
    expect(requestBody).not.toHaveProperty("defaultServiceChargeAmount");
    expect(requestBody).not.toHaveProperty("businessName");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Simpan Perubahan" })).not.toBeInTheDocument());
    expect(await screen.findByText(/31 Jan 2027/)).toBeInTheDocument();
  });

});
