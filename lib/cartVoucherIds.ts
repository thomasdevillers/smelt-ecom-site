import { digest } from "./admin/store";
export const cartGeneration = (environment: "live" | "test", id: string, createdAt: number) =>
  digest(`cart-campaign/${environment}/${id}/${createdAt}`);
export const cartReceiptId = (environment: "live" | "test", generation: string, step: number) =>
  digest(`cart-email/${environment}/${generation}/${step}`);
export const cartIdempotencyKey = (id: string, step: number) => `cart-recovery/${id}/${step}`;
