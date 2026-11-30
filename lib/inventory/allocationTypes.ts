import type { CartState } from "../cartReducer";
export interface PurchaseAllocation extends CartState {
  batch?: string;
  preorderGreen?: number;
  preorderCream?: number;
  originalPreorderGreen?: number;
  originalPreorderCream?: number;
  preorderOnly?: boolean;
  status: "held" | "paid" | "released" | "expired";
  createdAt: string;
  releasedAt?: string;
}
export type InventoryScope = "live" | "test" | "local-preorder-test";
