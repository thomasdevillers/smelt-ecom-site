import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  redis: { hgetall: vi.fn(), get: vi.fn(), set: vi.fn(), hsetnx: vi.fn() },
  get: vi.fn(),
  save: vi.fn(),
  handled: vi.fn(),
}));
vi.mock("./store", async (original) => ({
  ...(await original<typeof import("./store")>()),
  adminStore: () => mocks.redis,
}));
vi.mock("../emailAuditPersistence", async (original) => ({
  ...(await original<typeof import("../emailAuditPersistence")>()),
  sqlEmailAudit: async () => ({ get: mocks.get, save: mocks.save, handled: mocks.handled }),
}));
import { getEmailAudit, markEmailIssueHandled, runEmailAudit } from "./emailAudit";
const reference = "smeltp-12345678-1234-4123-8123-123456789abc";
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("EMAIL_AUDIT_STORE", "postgres");
  vi.stubEnv("EMAIL_AUDIT_PAUSED", "false");
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv("PAYSTACK_SECRET_KEY", "sk_test_synthetic");
  mocks.redis.hgetall.mockResolvedValue({});
});
afterEach(() => vi.unstubAllEnvs());
describe("SQL email audit snapshot/resolution authority", () => {
  it("reads selected SQL state without consulting inactive Redis snapshots/markers", async () => {
    mocks.get.mockResolvedValue({ ranAt: "2026-11-27T12:00:00Z", checked: 1, issues: [] });
    expect(await getEmailAudit()).toMatchObject({ checked: 1 });
    expect(mocks.redis.get).not.toHaveBeenCalled();
    expect(mocks.redis.hgetall).not.toHaveBeenCalled();
  });
  it("writes the report and handled marker only to SQL", async () => {
    await runEmailAudit(Date.parse("2026-11-27T12:00:00Z"));
    expect(mocks.save).toHaveBeenCalledWith({
      ranAt: "2026-11-27T12:00:00.000Z",
      checked: 0,
      issues: [],
    });
    await markEmailIssueHandled(reference);
    expect(mocks.handled).toHaveBeenCalledWith(reference, expect.any(String));
    expect(mocks.redis.set).not.toHaveBeenCalled();
    expect(mocks.redis.hsetnx).not.toHaveBeenCalled();
  });
  it("does not fall back to Redis after SQL errors", async () => {
    mocks.get.mockRejectedValue(new Error("Synthetic SQL unavailable"));
    await expect(getEmailAudit()).rejects.toThrow();
    mocks.save.mockRejectedValue(new Error("Synthetic SQL unavailable"));
    await expect(runEmailAudit()).rejects.toThrow();
    expect(mocks.redis.get).not.toHaveBeenCalled();
    expect(mocks.redis.set).not.toHaveBeenCalled();
  });
  it("pauses before provider reads or mutations while allowing private snapshot reads", async () => {
    vi.stubEnv("EMAIL_AUDIT_PAUSED", "true");
    await expect(runEmailAudit()).rejects.toThrow("paused");
    await expect(markEmailIssueHandled(reference)).rejects.toThrow("paused");
    expect(mocks.redis.hgetall).not.toHaveBeenCalled();
    expect(mocks.handled).not.toHaveBeenCalled();
    mocks.get.mockResolvedValue(null);
    expect(await getEmailAudit()).toBeNull();
    await expect(markEmailIssueHandled("invalid")).rejects.toThrow("Invalid");
  });
});
