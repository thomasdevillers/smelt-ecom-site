import { adminStore } from "./admin/store";
import { defaultTheme, isTheme } from "./smeltmas";

export const themeKey = `smelt:storefront:smeltmas:2026:${process.env.VERCEL_ENV || process.env.NODE_ENV}`;
export const previewCookie = "smeltmas_preview";

export async function readTheme(timeout = 10000) {
  const value = await adminStore(timeout).get(themeKey);
  return isTheme(value) ? value : defaultTheme;
}
