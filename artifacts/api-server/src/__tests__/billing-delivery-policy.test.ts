import { describe, expect, it } from "vitest";
import { detectUndeliveredBilling, type Receipt } from "../lib/billing-delivery-policy";
const now = new Date("2026-12-23T09:00:00Z");
const r = (id: string, hour: number, status = "sent"): Receipt => ({id,status,createdAt:new Date(now.getTime()-hour*3600000)});
describe("billing delivery evidence", () => {
  it("requires three distinct SENT receipts with oldest at least 72h", () => {
    expect(detectUndeliveredBilling([r("a",80),r("b",50),r("c",26)],now)).toEqual({kind:"no_delivery_receipt",episode:"a",count:3});
    expect(detectUndeliveredBilling([r("a",70),r("b",50),r("c",26)],now)).toBeNull();
  });
  it("reports missing delivery receipts without asserting a recipient block", () => {
    const evidence = detectUndeliveredBilling([r("a",90),r("b",80),r("c",73)],now);
    expect(evidence).toEqual({kind:"no_delivery_receipt",episode:"a",count:3});
    expect(evidence).not.toHaveProperty("blocked");
  });
  it("never counts queue acceptance, unknown, failed or duplicate IDs", () => {
    expect(detectUndeliveredBilling([r("a",90),r("a",89),r("b",80,"unknown"),r("c",70,"queued"),r("d",25,"failed")],now)).toBeNull();
  });
  it("does not count recent single checks", () => {
    expect(detectUndeliveredBilling([r("a",90),r("b",50),r("c",4)],now)).toBeNull();
  });
  it("delivery/read resets the earlier streak", () => {
    for(const status of ["delivered","read"]) expect(detectUndeliveredBilling([r("a",90),r("b",80),r("c",70),r("d",50,status),r("e",30)],now)).toBeNull();
  });
  it("a newer unknown receipt interrupts the confirmed streak", () => {
    expect(detectUndeliveredBilling([r("a",90),r("b",80),r("c",70),r("d",25,"unknown")],now)).toBeNull();
  });
  it("does not infer blocked from an offline gateway", () => {
    expect(detectUndeliveredBilling([r("a",90,"unknown"),r("b",80,"unknown"),r("c",70,"unknown")],now)).toBeNull();
  });
});
