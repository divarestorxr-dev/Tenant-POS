import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeAuthAgent } from "./helpers/agent";
import {
  cleanupAll,
  createTestBooking,
  createTestPayment,
  createTestTenant,
  getDefaultSiteId,
  getSportSiteId,
} from "./helpers/factory";

let ownerAgent: Awaited<ReturnType<typeof makeAuthAgent>>;
let adminAgent: Awaited<ReturnType<typeof makeAuthAgent>>;
let defaultSiteId: number;
let sportSiteId: number;
let defaultPaymentId: number;
let sportPaymentId: number;

beforeAll(async () => {
  defaultSiteId = await getDefaultSiteId();
  sportSiteId = await getSportSiteId();
  ownerAgent = await makeAuthAgent("owner");
  adminAgent = await makeAuthAgent("admin");

  const defaultTenant = await createTestTenant({ siteId: defaultSiteId });
  const sportTenant = await createTestTenant({ siteId: sportSiteId });
  const defaultBooking = await createTestBooking(defaultTenant.id, { siteId: defaultSiteId });
  const sportBooking = await createTestBooking(sportTenant.id, { siteId: sportSiteId });

  const defaultPayment = await createTestPayment(defaultTenant.id, defaultBooking.id, {
    siteId: defaultSiteId,
    proofUrl: "payment-proofs/default-site-proof.pdf",
    approvalStatus: "pending_review",
  });
  const sportPayment = await createTestPayment(sportTenant.id, sportBooking.id, {
    siteId: sportSiteId,
    proofUrl: "payment-proofs/sport-site-proof.pdf",
    approvalStatus: "pending_review",
  });
  sportPaymentId = sportPayment.id;
  defaultPaymentId = defaultPayment.id;
});

afterAll(cleanupAll);

describe("pending payment proof site scope", () => {
  it("returns not found when a proof ID belongs to a different selected site", async () => {
    const response = await ownerAgent
      .get(`/api/pending-payments/${defaultPaymentId}/proof`)
      .set("x-site-id", String(sportSiteId));
    expect(response.status).toBe(404);
  });


  it("denies cross-site approval and rejection for a non-owner site-scoped admin", async () => {
    const approve = await adminAgent
      .post(`/api/pending-payments/${sportPaymentId}/approve`)
      .set("x-site-id", String(defaultSiteId))
      .send({});
    expect(approve.status).toBe(404);

    const reject = await adminAgent
      .post(`/api/pending-payments/${sportPaymentId}/reject`)
      .set("x-site-id", String(defaultSiteId))
      .send({ reason: "test cross-site denial" });
    expect(reject.status).toBe(404);
  });

  it("resolves the proof only in its owning site context", async () => {
    const response = await ownerAgent
      .get(`/api/pending-payments/${defaultPaymentId}/proof`)
      .set("x-site-id", String(defaultSiteId));
    // The isolated test has no real storage credentials; 502 confirms the scoped row was found.
    expect(response.status).toBe(502);
  });
});
