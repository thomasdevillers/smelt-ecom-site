import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  db: {
    cleanup: vi.fn(),
    due: vi.fn(),
    get: vi.fn(),
    remove: vi.fn(),
    close: vi.fn(),
    schedule: vi.fn(),
    claim: vi.fn(),
    settle: vi.fn(),
  },
  send: vi.fn(),
  payment: vi.fn(),
}));
vi.mock("../followupPersistence", () => ({
  assertFollowupsWritable: vi.fn(),
  followupsPaused: () => false,
  sqlFollowups: async () => mocks.db,
}));
vi.mock("../payments/followupPaystack", () => ({ followupPaymentState: mocks.payment }));
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: mocks.send };
  },
}));
import { processSQLFollowups } from "./sqlFollowupWorker";
import { parseFollowup } from "./checkoutFollowup";
const lead = parseFollowup(
  {
    id: "a7f2c83c-c1a9-4567-9345-cc49a8f01234",
    email: "synthetic@example.invalid",
    cart: { green: 1, cream: 0 },
  },
  Date.now() - 3600000,
)!;
const row = {
  state: "sending",
  payload: {
    lead: { ...lead, version: "frozen-original-version" },
    message: {
      from: "from@example.invalid",
      to: "owner@example.invalid",
      subject: "Frozen",
      text: "Frozen",
    },
  },
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.db.due.mockResolvedValue([lead.id]);
  mocks.db.get.mockResolvedValue(lead);
  mocks.db.claim.mockResolvedValue(row);
  mocks.payment.mockResolvedValue("unpaid");
  mocks.send.mockResolvedValue({ data: { id: "synthetic-provider-id" }, error: null });
});
afterEach(() => vi.unstubAllEnvs());
it("uses the frozen payload and original legacy identity, then closes after durable acceptance", async () => {
  expect(await processSQLFollowups()).toMatchObject({ alerted: 1 });
  expect(mocks.send).toHaveBeenCalledWith(row.payload.message, {
    idempotencyKey: "checkout-followup/frozen-original-version",
  });
  expect(mocks.db.settle).toHaveBeenCalledWith(row, "accepted");
  expect(mocks.db.close).toHaveBeenCalledWith(lead);
  expect(mocks.db.settle.mock.invocationCallOrder[0]).toBeLessThan(
    mocks.db.close.mock.invocationCallOrder[0],
  );
});
it.each(["paid", "pending"])("does not send when the payment state is %s", async (state) => {
  mocks.payment.mockResolvedValue(state);
  await processSQLFollowups();
  expect(mocks.send).not.toHaveBeenCalled();
});
it.each(["accepted", "manual_review"])("never replays an imported %s notice", async (state) => {
  mocks.db.claim.mockResolvedValue({ ...row, state });
  await processSQLFollowups();
  expect(mocks.send).not.toHaveBeenCalled();
  expect(mocks.db.close).toHaveBeenCalledWith(lead);
});
it.each([
  { error: { name: "internal_server_error" } },
  { error: { name: "validation_error" } },
  { data: {}, error: null },
])("holds ambiguous or terminal provider outcomes", async (result) => {
  mocks.send.mockResolvedValue(result);
  expect(await processSQLFollowups()).toMatchObject({ manual: 1 });
  expect(mocks.db.settle).toHaveBeenCalledWith(row, "manual_review");
  expect(mocks.db.schedule).not.toHaveBeenCalled();
});
it("holds network ambiguity rather than silently retrying", async () => {
  mocks.send.mockRejectedValue(new Error("network"));
  expect(await processSQLFollowups()).toMatchObject({ manual: 1 });
  expect(mocks.db.settle).toHaveBeenCalledWith(row, "manual_review");
});
it("retries an explicit rate rejection without creating a new receipt", async () => {
  mocks.send.mockResolvedValue({ error: { name: "rate_limit_exceeded" } });
  expect(await processSQLFollowups()).toMatchObject({ deferred: 1 });
  expect(mocks.db.settle).toHaveBeenCalledWith(row, "retry");
  expect(mocks.db.close).not.toHaveBeenCalled();
});
it("does not retry an accepted-but-not-persisted result or close the unresolved lead", async () => {
  mocks.db.settle.mockRejectedValue(new Error("db unavailable"));
  expect(await processSQLFollowups()).toMatchObject({ errors: 1 });
  expect(mocks.db.schedule).not.toHaveBeenCalled();
  expect(mocks.db.close).not.toHaveBeenCalled();
  expect(mocks.send).toHaveBeenCalledTimes(1);
});
it("does not send or claim for an already closed, stale or expired lead", async () => {
  mocks.db.get.mockResolvedValueOnce(null);
  await processSQLFollowups();
  expect(mocks.db.remove).toHaveBeenCalledWith("owner", lead.id);
  mocks.db.get.mockResolvedValueOnce({ ...lead, ownerClosed: true });
  await processSQLFollowups();
  expect(mocks.db.claim).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
});
