export const deliveryCutoff = Date.parse("2026-12-21T00:00:00+02:00");
export const seasonEnd = Date.parse("2026-12-27T00:00:00+02:00");
export const defaultTheme = { enabled: false, snow: true, autoEnd: true };
export type ThemeSettings = typeof defaultTheme;

export function isTheme(value: unknown): value is ThemeSettings {
  return (
    !!value &&
    typeof value === "object" &&
    Object.keys(defaultTheme).every(
      (key) => typeof (value as Record<string, unknown>)[key] === "boolean",
    )
  );
}

export function season(settings: ThemeSettings, now: number, preview = false) {
  const enabled = preview || (settings.enabled && (!settings.autoEnd || now < seasonEnd));
  return { enabled, delivery: enabled && now < deliveryCutoff, snow: enabled && settings.snow };
}
