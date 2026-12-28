import React from "react";
import { expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";
import TenantPos from "@/pages/tenant-pos";
import { apiFetch } from "@/lib/api";

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ data: { role: "owner" } }),
}));
vi.mock("@/contexts/site-context", () => ({
  ALL_SITES_SENTINEL: "ALL",
  useSite: () => ({ sites: [], activeSiteId: 1 }),
}));
vi.mock("@/lib/api", () => ({ apiFetch: vi.fn() }));
it("refreshes the booth and the open history after one void without reloading", async () => {
  let voids = 0;
  vi.mocked(apiFetch).mockImplementation(async (url) => {
    if (url.endsWith("/payments/7/void")) voids++;
    const balance = voids ? 1000 : 0;
    const item = {
      id: "qa",
      tenantId: 1,
      bookingId: null,
      businessName: "QA Shop",
      ownerName: "Test",
      areaName: "QA",
      boothNumber: "T-1",
      paymentStatus: voids ? "UNPAID" : "PAID",
      totalAmount: 1000,
      paidAmount: 1000 - balance,
      remainingAmount: balance,
      currentPeriodTotal: 1000,
      currentPeriodPaid: 1000 - balance,
      activeOutstanding: balance,
      openInvoiceCount: voids,
    };
    const data = url.endsWith("/floor-plan")
      ? [item]
      : url.endsWith("/payments")
        ? [
            {
              id: 7,
              receiptNumber: "QA7",
              amountPaid: 1000,
              paymentDate: "2026-12-14",
              createdAt: "2026-12-14",
              paymentMethod: "transfer",
              isVoided: !!voids,
            },
          ]
        : url.endsWith("/void")
          ? { paymentId: 7, isVoided: true }
          : url.endsWith("/invoices")
            ? []
            : null;
    return { ok: true, json: async () => data } as Response;
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <TenantPos />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByText("QA Shop"));
  fireEvent.click((await screen.findAllByText("Riwayat (1)"))[0]);
  expect(
    screen.getAllByText("Lunas", { selector: "span.inline-flex" }).length,
  ).toBeGreaterThan(0);
  fireEvent.click(
    screen.getAllByText("Void").find((e) => e.closest("button"))!,
  );
  fireEvent.change(screen.getByPlaceholderText("Masukkan alasan void..."), {
    target: { value: "Koreksi QA" },
  });
  fireEvent.click(screen.getByText("Ya, Void Sekarang"));
  await waitFor(() =>
    expect(screen.getAllByText("VOID").length).toBeGreaterThan(0),
  );
  await waitFor(() =>
    expect(
      screen.queryByText("Lunas", { selector: "span.inline-flex" }),
    ).toBeNull(),
  );
  expect(
    screen.getAllByText("Belum Bayar", { selector: "span.inline-flex" }).length,
  ).toBeGreaterThan(0);
  expect(voids).toBe(1);
  view.unmount();
  client.clear();
});
