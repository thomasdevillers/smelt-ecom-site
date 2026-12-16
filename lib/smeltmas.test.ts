import { describe, it, expect } from "vitest";
import { defaultTheme, season, isTheme } from "./smeltmas";

const live = { ...defaultTheme, enabled: true };
const before = Date.parse("2026-12-20T21:59:59.999Z");
const after = Date.parse("2026-12-26T22:00:00Z");

describe("Smeltmas", () => {
  it("keeps seasonal content off by default and allows private preview", () => {
    expect(season(defaultTheme, before)).toEqual({ enabled: false, snow: false, delivery: false });
    expect(season(defaultTheme, before, true)).toEqual({
      enabled: true,
      snow: true,
      delivery: true,
    });
  });
  it("removes the promise at midnight SAST on the 21st independently of snow", () => {
    expect(season(live, before).delivery).toBe(true);
    expect(season({ ...live, snow: false }, before + 1)).toEqual({
      enabled: true,
      snow: false,
      delivery: false,
    });
  });
  it("ends after Boxing Day unless explicitly extended, without reviving delivery copy", () => {
    expect(season(live, after - 1).enabled).toBe(true);
    expect(season(live, after)).toEqual({ enabled: false, snow: false, delivery: false });
    expect(season({ ...live, autoEnd: false }, after)).toEqual({
      enabled: true,
      snow: true,
      delivery: false,
    });
    expect(season(defaultTheme, after, true).delivery).toBe(false);
  });
  it("requires boolean settings", () => {
    expect(isTheme(live)).toBe(true);
    expect(isTheme({ ...live, enabled: "false" })).toBe(false);
    expect(isTheme(null)).toBe(false);
    expect(isTheme({ enabled: true })).toBe(false);
  });
});
