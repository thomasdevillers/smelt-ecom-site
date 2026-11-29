import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  domain: {
    cleanup: vi.fn(),
    get: vi.fn(),
    suppressed: vi.fn(),
    create: vi.fn(),
    claim: vi.fn(),
    settle: vi.fn(),
    stop: vi.fn(),
    finalize: vi.fn(),
    pruneMissingLead: vi.fn(),
  },
  due: vi.fn(),
  lead: vi.fn(),
  remove: vi.fn(),
  schedule: vi.fn(),
  payment: vi.fn(),
  send: vi.fn(),
}));
vi.mock("./cartVoucherPersistence", () => ({
  assertCartEmailsWritable: vi.fn(),
  cartEmailsPaused: () => false,
  sqlCartEmails: async () => mocks.domain,
}));
vi.mock("./followupPersistence", () => ({ followupsPaused: () => false }));
vi.mock("./followupQueue", () => ({
  customerFollowupDue: mocks.due,
  getCustomerFollowup: mocks.lead,
  removeCustomerFollowup: mocks.remove,
  scheduleCustomerFollowup: mocks.schedule,
}));
vi.mock("./payments/followupPaystack", () => ({ followupPaymentState: mocks.payment }));
vi.mock("./cartEmailSequence", () => ({
  cartEmailConfiguration: () => ({
    apiKey: "synthetic",
    from: "from@example.invalid",
    siteUrl: "https://example.invalid",
  }),
  cartEmailMessage: () => ({
    from: "from@example.invalid",
    to: "to@example.invalid",
    subject: "Proposed",
    text: "Proposed",
    html: "Proposed",
  }),
}));
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: mocks.send };
  },
}));
import { processSQLCartEmails } from "./sqlCartEmailWorker";
const now = Date.now(),
  lead = {
    id: "synthetic-lead",
    email: "to@example.invalid",
    marketingConsent: true,
    createdAt: now - 2 * 3600000,
    updatedAt: now - 3600000 - 1000,
    version: "synthetic-version",
  };
const campaign = {
  id: lead.id,
  email: lead.email,
  status: "active",
  nextStep: 0,
  nextDue: now - 1000,
  createdAt: now - 1000,
};
const job = {
  state: "sending",
  attempts: 1,
  idempotencyKey: "cart-recovery/original-source-id/0",
  message: {
    from: "original@example.invalid",
    to: lead.email,
    subject: "Frozen",
    text: "Frozen",
    html: "Frozen",
  },
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.due.mockResolvedValue([lead.id]);
  mocks.lead.mockResolvedValue(lead);
  mocks.domain.get.mockResolvedValue(campaign);
  mocks.domain.suppressed.mockResolvedValue(null);
  mocks.domain.claim.mockResolvedValue(job);
  mocks.domain.create.mockResolvedValue(campaign);
  mocks.payment.mockResolvedValue("unpaid");
  mocks.send.mockResolvedValue({ error: null, data: { id: "synthetic-id" } });
});
afterEach(() => vi.unstubAllEnvs());
it("sends only the frozen body/original identity and finalizes after durable provider acceptance", async () => {
  expect(await processSQLCartEmails(now)).toMatchObject({ sent: 1, errors: 0 });
  expect(mocks.send).toHaveBeenCalledWith(job.message, { idempotencyKey: job.idempotencyKey });
  expect(mocks.domain.settle).toHaveBeenCalledWith(job, "accepted", "synthetic-id");
  expect(mocks.domain.settle.mock.invocationCallOrder[0]).toBeLessThan(
    mocks.domain.finalize.mock.invocationCallOrder[0],
  );
});
it.each(["paid", "pending"])(
  "does not dispatch when the current payment is %s",
  async (payment) => {
    mocks.payment.mockResolvedValue(payment);
    await processSQLCartEmails(now);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.domain.claim).not.toHaveBeenCalled();
  },
);
it.each(["accepted", "manual_review"])("does not replay an imported %s receipt", async (state) => {
  mocks.domain.claim.mockResolvedValue({ ...job, state });
  await processSQLCartEmails(now);
  expect(mocks.send).not.toHaveBeenCalled();
  expect(mocks.domain.create).not.toHaveBeenCalled();
});
it("checks consent/suppression before querying payment or creating vouchers", async () => {
  mocks.domain.suppressed.mockResolvedValue({ at: "original", source: "customer" });
  expect(await processSQLCartEmails(now)).toMatchObject({ suppressed: 1 });
  expect(mocks.payment).not.toHaveBeenCalled();
  expect(mocks.domain.create).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
});
it("never recreates or extends an expired original send window", async () => {
  mocks.domain.get.mockResolvedValue({ ...campaign, nextDue: now - 24 * 3600000 });
  expect(await processSQLCartEmails(now)).toMatchObject({ manual: 1 });
  expect(mocks.domain.stop).toHaveBeenCalledWith(expect.anything(), "manual");
  expect(mocks.domain.create).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
});
it("prunes a missing lead through the locked recheck rather than deleting a newly saved queue entry", async () => {
  mocks.lead.mockResolvedValue(null);
  await processSQLCartEmails(now);
  expect(mocks.domain.pruneMissingLead).toHaveBeenCalledWith(lead.id);
  expect(mocks.remove).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
});
it("holds network ambiguity, missing IDs and generic provider errors", async () => {
  for (const result of [{ error: null, data: {} }, { error: { name: "internal_server_error" } }]) {
    mocks.send.mockResolvedValue(result);
    expect(await processSQLCartEmails(now)).toMatchObject({ manual: 1 });
    expect(mocks.domain.settle).toHaveBeenLastCalledWith(job, "manual_review");
  }
  mocks.send.mockRejectedValue(Error("Network"));
  expect(await processSQLCartEmails(now)).toMatchObject({ manual: 1 });
});
it("retries explicit rate rejection with the existing frozen job and bounded backoff", async () => {
  mocks.send.mockResolvedValue({ error: { name: "rate_limit_exceeded" } });
  expect(await processSQLCartEmails(now)).toMatchObject({ deferred: 1 });
  expect(mocks.domain.settle).toHaveBeenCalledWith(job, "retry", undefined, 5 * 60000);
  expect(mocks.schedule).toHaveBeenCalledWith(lead.id, now + 5 * 60000);
});
it("does not schedule another send after provider acceptance cannot be persisted", async () => {
  mocks.domain.settle.mockRejectedValue(Error("SQL offline"));
  expect(await processSQLCartEmails(now)).toMatchObject({ errors: 1 });
  expect(mocks.schedule).not.toHaveBeenCalled();
  expect(mocks.domain.finalize).not.toHaveBeenCalled();
});
it("finalizes a previously accepted result after a failed campaign update without sending twice", async () => {
  mocks.domain.finalize.mockRejectedValueOnce(Error("SQL offline")).mockResolvedValue(true);
  expect(await processSQLCartEmails(now)).toMatchObject({ errors: 1 });
  mocks.domain.claim.mockResolvedValue({ ...job, state: "accepted" });
  await processSQLCartEmails(now);
  expect(mocks.send).toHaveBeenCalledTimes(1);
});
