import PDFDocument from "pdfkit";

export interface PrivateReceiptData {
  receiptNumber: string;
  invoiceNumber: string;
  businessName: string;
  ownerName: string;
  companyName: string;
  siteName: string;
  amount: number;
  paidAt: Date;
  paymentMethod: string;
}

export function privateReceiptEligible(input: {
  approvalStatus: string; paymentStatus: string; isVoided: boolean;
  invoiceStatus: string; outstandingAmount: number; amount: number;
  refundAmount: number; duplicateOfPaymentId: number | null;
  waStatus: string; waError: string | null; fileUrl: string;
}): boolean {
  return input.approvalStatus === "approved" && input.paymentStatus.toLowerCase() === "paid" &&
    !input.isVoided && input.invoiceStatus === "paid" && input.outstandingAmount === 0 &&
    Number.isFinite(input.amount) && input.amount > 0 && input.refundAmount === 0 &&
    input.duplicateOfPaymentId === null &&
    input.waStatus === "skipped" && input.waError === null && input.fileUrl === "";
}

export async function renderPrivateReceiptPdf(data: PrivateReceiptData): Promise<Buffer> {
  const doc = new PDFDocument({ size: "A5", margin: 32,
    info: { Title: `Kwitansi ${data.receiptNumber}`, Author: data.companyName } });
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("error", reject);
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.font("Helvetica-Bold").fontSize(14).fillColor("#16373c").text(data.companyName);
    doc.font("Helvetica").fontSize(10).text(data.siteName).moveDown();
    doc.font("Helvetica-Bold").fontSize(20).text("KWITANSI PEMBAYARAN").moveDown(0.7);
    const rows = [
      ["No. Kwitansi", data.receiptNumber],
      ["No. Invoice", data.invoiceNumber],
      ["Tenant", data.businessName],
      ["Pemilik", data.ownerName],
      ["Pembayaran tercatat", data.paidAt.toLocaleString("id-ID", { timeZone: "Asia/Jakarta" }) + " WIB"],
      ["Metode pembayaran", data.paymentMethod],
    ];
    for (const [label,value] of rows) {
      doc.font("Helvetica").fontSize(10).fillColor("#59666b").text(label!);
      doc.font("Helvetica-Bold").fontSize(12).fillColor("#16373c").text(value!).moveDown(0.55);
    }
    doc.moveDown(0.5).font("Helvetica-Bold").fontSize(20).fillColor("#18724d")
      .text("Rp" + data.amount.toLocaleString("id-ID"));
    doc.fontSize(12).text("LUNAS").moveDown();
    doc.font("Helvetica").fontSize(9).fillColor("#59666b")
      .text("Salinan dari catatan pembayaran disetujui. Bukan penerbitan transaksi baru.");
    doc.end();
  });
}
