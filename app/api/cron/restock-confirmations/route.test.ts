import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("@/lib/restockConfirmationJobs", () => ({ runRestockConfirmations: mocks.run }));
import { GET } from "./route";
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("CRON_SECRET", "synthetic");
});
afterEach(() => vi.unstubAllEnvs());
const request = (auth = true) =>
  new Request("https://example.invalid/api/cron/restock-confirmations", {
    headers: auth ? { authorization: "Bearer synthetic" } : {},
  });
describe("private restock confirmation worker", () => {
  it("authenticates before accessing business state or providers", async () => {
    expect((await GET(request(false))).status).toBe(401);
    expect(mocks.run).not.toHaveBeenCalled();
  });
  it("returns aggregates and reports persistence failure without exposing provider details", async () => {
    mocks.run.mockResolvedValue({ accepted: 0, states: { accepted: 5 }, expiredLists: 0 });
    expect(await (await GET(request())).json()).toMatchObject({ accepted: 0 });
    mocks.run.mockResolvedValue({ acceptancePersistenceFailed: 1 });
    expect((await GET(request())).status).toBe(503);
    mocks.run.mockRejectedValue(new Error("Private provider payload"));
    expect(await (await GET(request())).json()).toEqual({
      error: "Restock confirmations unavailable.",
    });
  });
});
