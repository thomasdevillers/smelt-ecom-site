import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("@/lib/orderNotificationJobs", () => ({ runOrderNotificationJobs: mocks.run }));
import { GET } from "./route";
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("CRON_SECRET", "synthetic");
});
afterEach(() => vi.unstubAllEnvs());
const request = (auth = true) =>
  new Request("https://example.invalid/api/cron/order-notifications", {
    headers: auth ? { authorization: "Bearer synthetic" } : {},
  });
describe("durable order notification cron", () => {
  it("authenticates before invoking any sender", async () => {
    expect((await GET(request(false))).status).toBe(401);
    expect(mocks.run).not.toHaveBeenCalled();
  });
  it("returns only aggregate results and fails without leaking provider data", async () => {
    mocks.run.mockResolvedValue({ accepted: 0, retried: 0, states: { accepted: 422 } });
    expect(await (await GET(request())).json()).toMatchObject({ accepted: 0 });
    mocks.run.mockResolvedValue({ acceptancePersistenceFailed: 1, states: { sending: 1 } });
    expect((await GET(request())).status).toBe(503);
    mocks.run.mockRejectedValue(new Error("Sensitive provider data"));
    expect(await (await GET(request())).json()).toEqual({
      error: "Order notification processing unavailable.",
    });
  });
});
