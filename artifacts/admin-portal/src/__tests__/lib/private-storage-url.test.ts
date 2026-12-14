import { describe, it, expect } from "vitest";
import { privateStorageUrlForSite } from "@/lib/private-storage-url";

describe("private Storage links carry the owning site", () => {
  it("scopes the Sport Center contract without changing its encoded object path", () => {
    expect(privateStorageUrlForSite("/api/storage/private/contract-docs?path=folder%2Fqa.pdf", 2))
      .toBe("/api/storage/private/contract-docs?path=folder%2Fqa.pdf&siteId=2");
  });
  it("scopes a receipt and replaces stale site parameters", () => {
    expect(privateStorageUrlForSite("/api/storage/private/expense-receipts?path=qa.pdf&siteId=1&siteId=3", 2))
      .toBe("/api/storage/private/expense-receipts?path=qa.pdf&siteId=2");
  });
  it("does not change external links, public objects, or other routes", () => {
    for (const url of ["https://example.com/api/storage/private/contract-docs?path=x.pdf",
      "//example.com/api/storage/private/contract-docs?path=x.pdf",
      "/api/storage/public/tenant-logos?path=x.png",
      "/uploads/legacy.pdf", "blob:example", "/api/storage/private/other?path=x"]) {
      expect(privateStorageUrlForSite(url, 2)).toBe(url);
    }
  });
  it("does not send ALL, invalid, or absent site IDs", () => {
    const url = "/api/storage/private/contract-docs?path=x.pdf";
    for (const id of [0,-1,1.5,NaN,null,undefined]) {
      expect(privateStorageUrlForSite(url, id)).toBe(url);
    }
  });
});
