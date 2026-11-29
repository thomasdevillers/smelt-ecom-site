import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  domain: { get: vi.fn(), claim: vi.fn(), settle: vi.fn(), skip: vi.fn() },
  send: vi.fn(),
  completed: vi.fn(),
  create: vi.fn(),
  hasReview: vi.fn(),
  hasInvite: vi.fn(),
}));
vi.mock("./reviewOutreachPersistence", () => ({
  assertReviewOutreachWritable: vi.fn(),
  reviewOutreachPaused: () => false,
  sqlReviewOutreach: async () => mocks.domain,
}));
vi.mock("./orderFulfilment", () => ({ completedOrderDates: mocks.completed }));
vi.mock("./reviewStore", () => ({
  createReviewInvitation: mocks.create,
  hasCurrentReviewInvitation: mocks.hasInvite,
  hasReviewForOrder: mocks.hasReview,
}));
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: mocks.send };
  },
}));
import { deliverSQLReviewOutreach, processSQLReviewRequests } from "./sqlReviewOutreachWorker";
import { digest } from "./admin/store";
const id = digest("synthetic-order"),
  row = {
    kind: "request",
    id,
    state: "sending",
    idempotencyKey: `review-refund/2026-10-08/${id}`,
    message: {
      from: "from@example.invalid",
      to: "to@example.invalid",
      subject: "Frozen",
      text: "Frozen",
      html: "<p>Frozen</p>",
    },
    payload: { status: "pending", startedAt: Date.now(), offer: "manual_refund" },
  };
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("RESEND_API_KEY", "synthetic-never-used");
  mocks.domain.claim.mockResolvedValue(row);
  mocks.domain.settle.mockImplementation(async (_row, outcome, providerId) => ({
    state: outcome,
    payload:
      outcome === "accepted"
        ? { status: "accepted", id: providerId, acceptedAt: new Date().toISOString() }
        : row.payload,
  }));
  mocks.send.mockResolvedValue({ error: null, data: { id: "synthetic-id" } });
  mocks.completed.mockResolvedValue({
    "synthetic-order": new Date(Date.now() - 20 * 86400000).toISOString(),
  });
  mocks.hasReview.mockResolvedValue(false);
  mocks.hasInvite.mockResolvedValue(false);
});
afterEach(() => vi.unstubAllEnvs());
it("sends the exact frozen payload with its original campaign identity, then persists acceptance", async () => {
  expect(await deliverSQLReviewOutreach("request", id)).toMatchObject({
    status: "accepted",
    id: "synthetic-id",
  });
  expect(mocks.send).toHaveBeenCalledWith(row.message, { idempotencyKey: row.idempotencyKey });
  expect(mocks.domain.settle).toHaveBeenCalledWith(row, "accepted", "synthetic-id");
});
it.each(["accepted", "terminal", "manual_review"])("does not replay %s jobs", async (state) => {
  mocks.domain.claim.mockResolvedValue({
    ...row,
    state,
    payload: { status: state === "accepted" ? "accepted" : "manual" },
  });
  await deliverSQLReviewOutreach("request", id).catch(() => {});
  expect(mocks.send).not.toHaveBeenCalled();
});
it("holds network ambiguity, missing IDs and generic provider failures", async () => {
  for (const result of [{ error: { name: "internal_server_error" } }, { error: null, data: {} }]) {
    mocks.send.mockResolvedValue(result);
    await expect(deliverSQLReviewOutreach("request", id)).rejects.toThrow("manual_review");
    expect(mocks.domain.settle).toHaveBeenLastCalledWith(row, "manual_review");
  }
  mocks.send.mockRejectedValue(Error("Network"));
  await expect(deliverSQLReviewOutreach("request", id)).rejects.toThrow("manual_review");
});
it("retries only explicit rate/quota rejection", async () => {
  mocks.send.mockResolvedValue({ error: { name: "rate_limit_exceeded" } });
  await expect(deliverSQLReviewOutreach("request", id)).rejects.toThrow("explicit_rejection");
  expect(mocks.domain.settle).toHaveBeenCalledWith(row, "retry");
});
it("never re-prepares or retries an accepted-but-not-persisted result", async () => {
  mocks.domain.settle.mockRejectedValue(Error("SQL offline"));
  await expect(deliverSQLReviewOutreach("request", id)).rejects.toThrow("SQL offline");
  expect(mocks.send).toHaveBeenCalledTimes(1);
  expect(mocks.create).not.toHaveBeenCalled();
});
it("fails before claiming when sender credentials are unavailable", async () => {
  vi.stubEnv("RESEND_API_KEY", "");
  await expect(deliverSQLReviewOutreach("request", id)).rejects.toThrow("configuration_incomplete");
  expect(mocks.domain.claim).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
});
it("requests atomic invitation/outbox creation only for new eligible orders", async () => {
  mocks.domain.get.mockResolvedValue(null);
  expect(await processSQLReviewRequests()).toMatchObject({ sent: 1 });
  expect(mocks.create).toHaveBeenCalledWith("synthetic-order", { queueOutreach: true });
});
it.each(["accepted", "terminal", "manual_review"])(
  "skips existing %s receipts before preparing invitations",
  async (state) => {
    mocks.domain.get.mockResolvedValue({ ...row, state });
    expect(await processSQLReviewRequests()).toMatchObject({ sent: 0, errors: 0 });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.domain.claim).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  },
);
it("preserves existing invitations/reviews rather than rotating tokens for outreach", async () => {
  mocks.domain.get.mockResolvedValue(null);
  mocks.hasInvite.mockResolvedValue(true);
  expect(await processSQLReviewRequests()).toMatchObject({ sent: 0, skipped: 1 });
  expect(mocks.domain.skip).toHaveBeenCalledWith(
    "request",
    id,
    `review-request/${id}`,
    expect.objectContaining({ status: "skipped", reason: "invitation_exists" }),
  );
  expect(mocks.create).not.toHaveBeenCalled();
});
