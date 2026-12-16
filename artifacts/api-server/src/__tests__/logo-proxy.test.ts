import { isAllowedUrl } from "../routes/logo-proxy";

describe("public logo proxy allowlist", () => {
  it("accepts only public tenant-logo objects from Supabase hosts", () => {
    expect(isAllowedUrl("https://project.supabase.co/storage/v1/object/public/tenant-logos/logo.webp")).toBe(true);
    expect(isAllowedUrl("https://project.supabase.in/storage/v1/object/public/tenant-logos/logo.webp")).toBe(true);
  });

  it("rejects private payment and contract buckets", () => {
    expect(isAllowedUrl("https://project.supabase.co/storage/v1/object/public/payment-proofs/proof.pdf")).toBe(false);
    expect(isAllowedUrl("https://project.supabase.co/storage/v1/object/public/contract-docs/contract.pdf")).toBe(false);
  });

  it("rejects host spoofing, redirects, credentials, and path traversal", () => {
    expect(isAllowedUrl("https://project.supabase.co.evil.test/storage/v1/object/public/tenant-logos/logo.webp")).toBe(false);
    expect(isAllowedUrl("https://project.supabase.co/storage/v1/object/public/tenant-logos/../payment-proofs/proof.pdf")).toBe(false);
    expect(isAllowedUrl("https://user:pass@project.supabase.co/storage/v1/object/public/tenant-logos/logo.webp")).toBe(false);
    expect(isAllowedUrl("http://project.supabase.co/storage/v1/object/public/tenant-logos/logo.webp")).toBe(false);
  });
});
