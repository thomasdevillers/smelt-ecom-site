// Manual storefront switch. See docs/operations.md before changing it.
export const PREORDER_MODE = false;
export const PREORDER_PRICE: number = 550;
export const REGULAR_PRICE: number = 550;
/** Per-hat saving for pre-ordering. Discount copy is hidden when this is 0. */
export const PREORDER_SAVING = REGULAR_PRICE - PREORDER_PRICE;
export const PREORDER_DEADLINE = "2026-12-22T00:00:00+02:00";
export const PREORDER_DATE_LABEL = "22 December 2026";
export const PREORDER_COPY = "Pre-orders ship on 22 December.";

export function countdownParts(now: number) {
  const seconds = Math.max(0, Math.floor((Date.parse(PREORDER_DEADLINE) - now) / 1000));
  return [
    Math.floor(seconds / 86400),
    Math.floor(seconds / 3600) % 24,
    Math.floor(seconds / 60) % 60,
    seconds % 60,
  ];
}
