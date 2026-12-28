import { describe, expect, it } from "vitest";
import { privateReceiptEligible, renderPrivateReceiptPdf } from "../lib/private-receipt-delivery";
const base = {approvalStatus:"approved",paymentStatus:"PAID",isVoided:false,invoiceStatus:"paid",
  outstandingAmount:0,amount:3000,refundAmount:0,duplicateOfPaymentId:null,waStatus:"skipped",waError:null,fileUrl:""};
describe("private receipt recovery", () => {
  it("accepts exactly an unattempted paid receipt", () => expect(privateReceiptEligible(base)).toBe(true));
  it.each([
    {approvalStatus:"pending_review"},{paymentStatus:"pending"},{isVoided:true},{invoiceStatus:"overdue"},
    {outstandingAmount:1},{refundAmount:1},{duplicateOfPaymentId:2},{waStatus:"pending"},
    {waStatus:"sent"},{waError:"PRIVATE_RECEIPT_CLAIMED"},{fileUrl:"existing"},
    {amount:0},{amount:NaN},
  ])("rejects ineligible or previously claimed receipt %j", patch =>
    expect(privateReceiptEligible({...base,...patch})).toBe(false));
  it("renders a valid PDF from synthetic approved payment without network", async () => {
    const pdf = await renderPrivateReceiptPdf({receiptNumber:"QA-1",invoiceNumber:"QA-INV",
      businessName:"Synthetic tenant",ownerName:"QA Owner",companyName:"CST QA",siteName:"QA site",
      amount:3000,paidAt:new Date("2026-12-23T08:34:56Z"),paymentMethod:"transfer"});
    expect(pdf.subarray(0,5).toString()).toBe("%PDF-");
    expect(pdf.length).toBeGreaterThan(1000);
    expect(pdf.toString("latin1")).toContain("%%EOF");
  });
});
