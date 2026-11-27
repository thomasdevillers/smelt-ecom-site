import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ auth: vi.fn(), page: vi.fn(), store: vi.fn() }));
vi.mock("@/lib/admin/auth", () => ({ requireAdmin: mocks.auth }));
vi.mock("@/lib/orderNotificationPersistence", () => ({
  orderNotificationStore: mocks.store,
  sqlOrderNotifications: async () => ({ page: mocks.page }),
}));
import { GET } from "./route";
import { AdminError } from "@/lib/admin/store";
beforeEach(() => {
  vi.resetAllMocks();
  mocks.store.mockReturnValue("postgres");
});
describe("private notification job inspection", () => {
  it("requires admin authentication before reading any notification state", async () => {
    mocks.auth.mockRejectedValue(new AdminError("Sign in", 401));
    expect(
      (await GET(new Request("https://example.invalid/api/admin/notification-jobs"))).status,
    ).toBe(401);
    expect(mocks.page).not.toHaveBeenCalled();
  });
  it("uses selected SQL state and private no-store responses", async () => {
    mocks.page.mockResolvedValue({ jobs: [], total: 0, page: 1, pageCount: 0 });
    const response = await GET(
      new Request("https://example.invalid/api/admin/notification-jobs?state=manual_review&page=2"),
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.page).toHaveBeenCalledWith(2, "manual_review");
    mocks.store.mockReturnValue("redis");
    expect(
      (await GET(new Request("https://example.invalid/api/admin/notification-jobs"))).status,
    ).toBe(503);
  });
});
