const sales = vi.hoisted(() => ({ preorder: true }));
vi.mock("../salesMode", async (original) => ({
  ...(await original<typeof import("../salesMode")>()),
  get PREORDER_MODE() {
    return sales.preorder;
  },
}));
import { afterEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ eval: vi.fn() }));
vi.mock("../admin/store", () => ({
  adminStore: () => ({ eval: mocks.eval }),
  AdminError: class extends Error {},
}));
vi.mock("./inventory", () => ({ getInventory: vi.fn(), RESERVATION_TTL_SECONDS: 3600 }));
import { getAvailability, reservePurchase } from "./purchaseStore";
import { PREORDER_BATCH } from "./preorders";
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  sales.preorder = true;
});
describe("manual pre-order availability", () => {
  it.each([
    [0, 0],
    [98, 100],
  ])("sells physical stock in normal mode with quota %i/%i", async (green, cream) => {
    sales.preorder = false;
    mocks.eval.mockResolvedValueOnce(1).mockResolvedValueOnce([16, 29, green, cream]);
    expect(await getAvailability()).toMatchObject({
      green: 16,
      cream: 29,
      preorder: { green: 0, cream: 0 },
    });
    mocks.eval.mockResolvedValueOnce(1).mockResolvedValueOnce([1, 0, 0]);
    expect(
      await reservePurchase({ green: 1, cream: 0 }, "normal-sale", {
        accepted: true,
        batch: PREORDER_BATCH,
        quantities: { green: 1, cream: 0 },
      }),
    ).toEqual({ reserved: true });
    expect(mocks.eval.mock.calls.at(-1)?.[2]).toEqual([
      "normal-sale",
      1,
      0,
      0,
      0,
      expect.any(String),
      "0",
      PREORDER_BATCH,
    ]);
  });
  it("keeps pre-orders open after the countdown and hides old physical counters", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    mocks.eval.mockResolvedValueOnce(1).mockResolvedValueOnce([0, 1, 98, 100]);
    expect(await getAvailability()).toMatchObject({
      green: 0,
      cream: 0,
      preorder: { green: 98, cream: 100 },
    });
    mocks.eval.mockResolvedValueOnce(1).mockResolvedValueOnce([1, 1, 0]);
    expect(
      await reservePurchase({ green: 1, cream: 0 }, "campaign", {
        accepted: true,
        batch: PREORDER_BATCH,
        quantities: { green: 1, cream: 0 },
      }),
    ).toMatchObject({
      reserved: true,
      preorder: { arrival: "22 December 2026", timing: "dispatch" },
    });
    expect(mocks.eval.mock.calls.at(-1)?.[2]).toEqual([
      "campaign",
      1,
      0,
      1,
      0,
      "2026-12-01T10:00:00.000Z",
      "1",
      PREORDER_BATCH,
    ]);
  });
});
