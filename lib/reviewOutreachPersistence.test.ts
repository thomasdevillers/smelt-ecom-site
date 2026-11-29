import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ domain: { get: vi.fn() }, redis: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("./db/client", () => ({ postgresStore: () => ({ db: {} }) }));
vi.mock("./db/review-outreach", () => ({ reviewOutreachDomain: () => mocks.domain }));
vi.mock("./admin/store", async (original) => ({
  ...(await original<typeof import("./admin/store")>()),
  adminStore: () => {
    mocks.redis();
    throw Error("Redis business fallback forbidden");
  },
}));
import {
  assertReviewOutreachWritable,
  reviewOutreachStore,
  reviewOutreachPaused,
  sqlReviewOutreach,
} from "./reviewOutreachPersistence";
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("REVIEW_OUTREACH_STORE", "postgres");
  vi.stubEnv("REVIEW_OUTREACH_PAUSED", "false");
  vi.stubEnv("ORDER_STORE", "postgres");
  vi.stubEnv("REVIEW_CUSTOM_STORE", "postgres");
  vi.stubEnv("PAYSTACK_SECRET_KEY", "sk_test_synthetic");
  vi.stubEnv("VERCEL_ENV", "");
});
afterEach(() => vi.unstubAllEnvs());
it("requires SQL review/order ownership and valid mode before selection", () => {
  expect(reviewOutreachStore()).toBe("postgres");
  vi.stubEnv("ORDER_STORE", "redis");
  expect(() => reviewOutreachStore()).toThrow("requires");
  vi.stubEnv("ORDER_STORE", "postgres");
  vi.stubEnv("REVIEW_CUSTOM_STORE", "redis");
  expect(() => reviewOutreachStore()).toThrow("requires");
});
it("fails closed in previews and on invalid selectors/pauses", () => {
  vi.stubEnv("VERCEL_ENV", "preview");
  expect(() => reviewOutreachStore()).toThrow("previews");
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv("REVIEW_OUTREACH_STORE", "invalid");
  expect(() => reviewOutreachStore()).toThrow("invalid");
  vi.stubEnv("REVIEW_OUTREACH_STORE", "postgres");
  vi.stubEnv("REVIEW_OUTREACH_PAUSED", "invalid");
  expect(() => reviewOutreachPaused()).toThrow("invalid");
});
it("blocks preparation/delivery while paused without contacting Redis or providers", () => {
  vi.stubEnv("REVIEW_OUTREACH_PAUSED", "true");
  expect(() => assertReviewOutreachWritable()).toThrow("paused");
  expect(mocks.redis).not.toHaveBeenCalled();
});
it("does not fall back to Redis when SQL reads fail", async () => {
  mocks.domain.get.mockRejectedValue(Error("SQL offline"));
  await expect((await sqlReviewOutreach()).get("request", "id")).rejects.toThrow("SQL offline");
  expect(mocks.redis).not.toHaveBeenCalled();
});
