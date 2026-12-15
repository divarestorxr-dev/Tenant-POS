import React from "react";
import { describe, it, expect, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders, withUser } from "@/test/render-utils";
import BukuJurnal from "@/pages/buku-jurnal";

vi.mock("@/contexts/site-context",()=>({useSite:()=>({activeSite:{id:1,code:"TOD_M1_BANDARA",companyName:"QA company"}})}));
vi.mock("@/lib/api",()=>({apiFetch:(url:string)=>global.fetch(url)}));

describe("Buku Jurnal archive filter",()=>{
  it("defaults to active and switches to clearly labelled archive view",async()=>{
    vi.mocked(global.fetch).mockImplementation(async (url:any)=>{
      const archived=String(url).includes("history_scope=archived_test");
      return {ok:true,status:200,json:async()=>({data:[{id:archived?2:1,journalId:archived?"QA-OLD":"QA-ACTIVE",transactionDate:"2026-12-01",description:archived?"Synthetic history":"Active entry",status:archived?"archived_test":"posted",debitAmount:"50",creditAmount:"50"}],total:archived?1:2,page:1,limit:50,movements:{totalDebit:archived?"50":"150",totalCredit:archived?"50":"150"}})} as Response;
    });
    renderWithProviders(<BukuJurnal/>,{user:withUser()});
    await screen.findByText("QA-ACTIVE");
    expect(screen.getByRole("button",{name:"Jurnal Aktif"})).toHaveAttribute("aria-pressed","true");
    fireEvent.click(screen.getByRole("button",{name:"Arsip Pengujian"}));
    await screen.findByText("QA-OLD");
    expect(screen.getByText(/bukan transaksi keuangan aktif/)).toBeInTheDocument();
    expect(screen.queryByText("QA-ACTIVE")).not.toBeInTheDocument();
    expect(screen.getByRole("button",{name:"Arsip Pengujian"})).toHaveAttribute("aria-pressed","true");
    fireEvent.click(screen.getByRole("button",{name:"Reset"}));
    await screen.findByText("QA-ACTIVE");
    await waitFor(()=>expect(screen.queryByText("QA-OLD")).not.toBeInTheDocument());
  });
});
