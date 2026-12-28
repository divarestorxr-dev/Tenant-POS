import React from "react";
import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import { renderWithProviders, withUser } from "@/test/render-utils";
import { SiteProvider, useSite } from "@/contexts/site-context";

const mockInvoices = [
  {
    id: 1,
    invoiceNumber: "INV-TENANT/202601/00001",
    tenantId: 1,
    tenantName: "Toko Maju",
    bookingId: 1,
    unitCode: "A01",
    rentAmount: "5000000",
    totalAmount: "5000000",
    paidAmount: "0",
    outstandingAmount: "5000000",
    status: "unpaid",
    dueDate: "2026-12-31",
    periodStart: "2026-01-01",
    periodEnd: "2026-01-31",
    createdAt: "2026-01-01T00:00:00Z",
  },
  {
    id: 2,
    invoiceNumber: "INV-TENANT/202601/00002",
    tenantId: 2,
    tenantName: "Butik Cantik",
    bookingId: 2,
    unitCode: "B02",
    rentAmount: "3000000",
    totalAmount: "3000000",
    paidAmount: "3000000",
    outstandingAmount: "0",
    status: "paid",
    dueDate: "2026-01-15",
    periodStart: "2026-01-01",
    periodEnd: "2026-01-31",
    createdAt: "2026-01-01T00:00:00Z",
  },
];

const sites = [
  { id: 1, code: "TOD_M1_BANDARA", name: "TOD M1", type: "mall_tenant", status: "active" },
  { id: 2, code: "SPORT_CENTER_BANDARA", name: "Sport Center", type: "sport_center", status: "active" },
];

function setupMock(invoices = mockInvoices) {
  vi.mocked(global.fetch).mockImplementation((url: string) => {
    if (String(url).includes("/api/auth/me")) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(withUser()) } as Response);
    }
    if (String(url).includes("/api/sites")) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(sites) } as Response);
    }
    if (String(url).includes("/payment-link")) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({
        link: "https://tenant-pos-dev.example.test/bayar/synthetic-test-link",
        invoiceNumber: mockInvoices[0].invoiceNumber,
      }) } as Response);
    }
    if (String(url).includes("/api/tenant-invoices") || String(url).includes("/api/tenants")) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(invoices) } as Response);
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) } as Response);
  });
}

function renderInvoicePage(Page: React.ComponentType) {
  return renderWithProviders(
    <SiteProvider>
      <Page />
    </SiteProvider>,
    { user: withUser() },
  );
}

function TestSiteSwitcher() {
  const { sites: availableSites, setActiveSite } = useSite();
  return (
    <div>
      {availableSites.map((site) => (
        <button key={site.id} type="button" onClick={() => setActiveSite(site)}>
          switch-{site.id}
        </button>
      ))}
    </div>
  );
}

describe("Fase 3 — Halaman Invoice Tenant (Frontend)", () => {
  it("render halaman invoice tanpa crash", async () => {
    setupMock();
    const TenantInvoices = (await import("@/pages/tenant-invoices")).default;
    const { container } = renderInvoicePage(TenantInvoices);
    expect(container).toBeTruthy();
  });

  it("menampilkan invoice dari API", async () => {
    setupMock();
    const TenantInvoices = (await import("@/pages/tenant-invoices")).default;
    renderInvoicePage(TenantInvoices);

    await waitFor(() => {
      expect(screen.getByText("INV-TENANT/202601/00001")).toBeInTheDocument();
    }, { timeout: 5000 });
  });

  it("langsung menghilangkan data site lama ketika site diganti", async () => {
    localStorage.setItem("mall_active_site_id", "2");

    let resolveTod: ((value: Response) => void) | undefined;
    const todResponse = new Promise<Response>((resolve) => {
      resolveTod = resolve;
    });

    vi.mocked(global.fetch).mockImplementation((url: string, options?: RequestInit) => {
      const requestUrl = String(url);
      if (requestUrl.includes("/api/auth/me")) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(withUser()) } as Response);
      }
      if (requestUrl.includes("/api/sites")) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(sites) } as Response);
      }
      if (requestUrl.includes("/api/tenant-invoices")) {
        const headers = (options?.headers ?? {}) as Record<string, string>;
        const siteId = headers["x-site-id"];
        if (siteId === "1") return todResponse;
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve([{ ...mockInvoices[0], id: 22, invoiceNumber: "SPORT-OLD-001" }]),
        } as Response);
      }
      if (requestUrl.includes("/api/tenants")) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) } as Response);
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) } as Response);
    });

    const TenantInvoices = (await import("@/pages/tenant-invoices")).default;
    renderWithProviders(
      <SiteProvider>
        <TestSiteSwitcher />
        <TenantInvoices />
      </SiteProvider>,
      { user: withUser() },
    );

    await waitFor(() => {
      expect(screen.getByText("SPORT-OLD-001")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "switch-1" }));

    await waitFor(() => {
      expect(screen.queryByText("SPORT-OLD-001")).not.toBeInTheDocument();
    });

    resolveTod?.({
      ok: true,
      status: 200,
      json: () => Promise.resolve([{ ...mockInvoices[1], id: 11, invoiceNumber: "TOD-NEW-001" }]),
    } as Response);

    await waitFor(() => {
      expect(screen.getByText("TOD-NEW-001")).toBeInTheDocument();
    });
  });

  it("menampilkan invoice dengan status paid", async () => {
    setupMock();
    const TenantInvoices = (await import("@/pages/tenant-invoices")).default;
    renderInvoicePage(TenantInvoices);

    await waitFor(() => {
      expect(screen.getByText("INV-TENANT/202601/00002")).toBeInTheDocument();
    }, { timeout: 5000 });
  });

  it("Total Tunggakan mengecualikan invoice future tetapi tetap menghitung tunggakan lama", async () => {
    const invoices = [
      {
        ...mockInvoices[0],
        id: 101,
        invoiceNumber: "INV-CURRENT-001",
        periodStart: "2020-09-01",
        periodEnd: "2020-09-30",
        status: "unpaid",
        outstandingAmount: "5000000",
      },
      {
        ...mockInvoices[0],
        id: 102,
        invoiceNumber: "INV-OLD-001",
        periodStart: "2020-08-01",
        periodEnd: "2020-08-31",
        status: "overdue",
        outstandingAmount: "3000000",
      },
      {
        ...mockInvoices[0],
        id: 103,
        invoiceNumber: "INV-FUTURE-001",
        periodStart: "2099-10-01",
        periodEnd: "2099-10-31",
        status: "unpaid",
        outstandingAmount: "7000000",
      },
    ];

    setupMock(invoices);
    const TenantInvoices = (await import("@/pages/tenant-invoices")).default;
    renderInvoicePage(TenantInvoices);

    expect(await screen.findByText("Rp 8.000.000")).toBeInTheDocument();
    expect(screen.queryByText("Rp 15.000.000")).not.toBeInTheDocument();
  });


  it("allows guarded cancellation of an unpaid future invoice via POST rather than deletion", async () => {
    const future = { ...mockInvoices[0], id: 401, invoiceNumber: "INV-FUTURE-CANCEL-001", periodStart: "2099-10-01", periodEnd: "2099-10-31", status: "unpaid", paidAmount: "0" };
    setupMock([future]);
    const TenantInvoices = (await import("@/pages/tenant-invoices")).default;
    renderInvoicePage(TenantInvoices);
    const row = within((await screen.findByText(future.invoiceNumber)).closest("tr")!);
    expect(row.getByText("Akan Datang")).toBeInTheDocument();
    expect(row.queryByRole("button", { name: "Bayar", exact: true })).not.toBeInTheDocument();
    expect(row.queryByRole("button", { name: "Kirim Link", exact: true })).not.toBeInTheDocument();
    expect(row.queryByRole("button", { name: "Salin Link", exact: true })).not.toBeInTheDocument();
    fireEvent.click(row.getByRole("button", { name: "Batalkan", exact: true }));
    const dialog = await screen.findByRole("dialog", { name: "Batalkan Invoice" });
    expect(within(dialog).getByText(future.invoiceNumber)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Ya, Batalkan" }));
    await waitFor(() => expect(vi.mocked(global.fetch).mock.calls.some(([url, options]) => String(url).endsWith("/api/tenant-invoices/401/cancel") && options?.method === "POST")).toBe(true));
    expect(vi.mocked(global.fetch).mock.calls.some(([, options]) => options?.method === "DELETE")).toBe(false);
  });

  it("does not expose cancellation for paid, partially paid, or cancelled invoices", async () => {
    const invoices = [
      { ...mockInvoices[1], id: 402, invoiceNumber: "INV-PAID-GUARD" },
      { ...mockInvoices[0], id: 403, invoiceNumber: "INV-PARTIAL-GUARD", status: "partial", paidAmount: "1000000" },
      { ...mockInvoices[0], id: 404, invoiceNumber: "INV-CANCELLED-GUARD", status: "cancelled" },
    ];
    setupMock(invoices);
    const TenantInvoices = (await import("@/pages/tenant-invoices")).default;
    renderInvoicePage(TenantInvoices);
    for (const invoice of invoices) {
      const row = within((await screen.findByText(invoice.invoiceNumber)).closest("tr")!);
      expect(row.queryByRole("button", { name: "Batalkan", exact: true })).not.toBeInTheDocument();
    }
  });

  it("invoice cancelled ditampilkan sebagai bukan piutang walau nilai historis outstanding masih tersimpan", async () => {
    const invoices = [{
      ...mockInvoices[0],
      id: 301,
      invoiceNumber: "INV-CANCELLED-001",
      status: "cancelled",
      outstandingAmount: "5000000",
      periodStart: "2020-01-01",
      periodEnd: "2020-01-31",
    }];

    setupMock(invoices);
    const TenantInvoices = (await import("@/pages/tenant-invoices")).default;
    renderInvoicePage(TenantInvoices);

    expect(await screen.findByText("Tidak menjadi piutang")).toBeInTheDocument();
    expect(screen.getByText("Dibatalkan")).toBeInTheDocument();
  });


  it("provides a direct payment-page link without requiring clipboard access", async () => {
    setupMock();
    const TenantInvoices = (await import("@/pages/tenant-invoices")).default;
    renderInvoicePage(TenantInvoices);
    fireEvent.click(await screen.findByRole("button", { name: "Salin Link" }));
    const dialog = await screen.findByRole("dialog", { name: "Link Pembayaran Tenant" });
    const link = within(dialog).getByRole("link", { name: "Buka Halaman Pembayaran" });
    expect(link).toHaveAttribute("href", "https://tenant-pos-dev.example.test/bayar/synthetic-test-link");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("does not show copy success when clipboard rejects and keeps the direct link available", async () => {
    setupMock();
    const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writeText = vi.fn().mockRejectedValue(new Error("Clipboard unavailable"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      const TenantInvoices = (await import("@/pages/tenant-invoices")).default;
      renderInvoicePage(TenantInvoices);
      fireEvent.click(await screen.findByRole("button", { name: "Salin Link" }));
      const dialog = await screen.findByRole("dialog", { name: "Link Pembayaran Tenant" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Salin Link" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("https://tenant-pos-dev.example.test/bayar/synthetic-test-link"));
      await waitFor(() => expect(within(dialog).queryByText("Link berhasil disalin ke clipboard!")).not.toBeInTheDocument());
      expect(within(dialog).getByRole("link", { name: "Buka Halaman Pembayaran" })).toBeInTheDocument();
    } finally {
      if (previous) Object.defineProperty(navigator, "clipboard", previous);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("only reports clipboard success after writeText resolves", async () => {
    setupMock();
    const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    let resolveCopy!: () => void;
    const writeText = vi.fn(() => new Promise<void>(resolve => { resolveCopy = resolve; }));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      const TenantInvoices = (await import("@/pages/tenant-invoices")).default;
      renderInvoicePage(TenantInvoices);
      fireEvent.click(await screen.findByRole("button", { name: "Salin Link" }));
      const dialog = await screen.findByRole("dialog", { name: "Link Pembayaran Tenant" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Salin Link" }));
      expect(within(dialog).queryByText("Link berhasil disalin ke clipboard!")).not.toBeInTheDocument();
      resolveCopy();
      expect(await within(dialog).findByText("Link berhasil disalin ke clipboard!")).toBeInTheDocument();
    } finally {
      if (previous) Object.defineProperty(navigator, "clipboard", previous);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

});
