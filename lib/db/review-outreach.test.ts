import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import * as s from "./schema";
import { reviewOutreachDomain } from "./review-outreach";
import { reviewDomain } from "./review-domain";
import { digest } from "../admin/store";
import type { ReviewInvitation } from "../reviewStore";
import type { ReviewOutreachReceipt } from "../reviewOutreachTypes";
import type { Snapshot } from "../../scripts/migration/baseline";
import { planReviewOutreach } from "../../scripts/migration/review-outreach-plan";
import {
  applyReviewOutreachPlan,
  verifyReviewOutreachPlan,
} from "../../scripts/migration/review-outreach-write";
const client = new PGlite({ extensions: { pg_trgm } }),
  db = drizzle(client, { schema: s });
let ms = Date.now();
const domain = reviewOutreachDomain(db, "test", () => new Date(ms));
const id = digest("synthetic-order"),
  identity = `review-request/${id}`,
  message = {
    from: "from@example.invalid",
    to: "to@example.invalid",
    subject: "Never sent",
    text: "Frozen",
    html: "<p>Frozen</p>",
  };
const pending = (): Extract<ReviewOutreachReceipt, { status: "pending" }> => ({
  status: "pending",
  startedAt: ms,
  message,
  offer: "manual_refund",
});
beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
}, 30000);
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  ms = Date.now();
  await client.exec("truncate environments cascade; truncate migration_imports");
  await db.insert(s.environments).values([
    { id: "test", paymentMode: "test" },
    { id: "live", paymentMode: "live" },
  ]);
});
it("freezes the original message/deadline and grants only one of eight simultaneous claims", async () => {
  const prepared = await domain.prepare("request", id, identity, pending());
  expect(
    (
      await domain.prepare("request", id, identity, {
        ...pending(),
        message: { ...message, text: "Changed" },
      })
    ).message,
  ).toEqual(message);
  const claims = await Promise.all(Array.from({ length: 8 }, () => domain.claim("request", id)));
  expect(claims.filter((row) => row?.state === "sending")).toHaveLength(1);
  const claimed = claims.find((row) => row?.state === "sending")!;
  expect(claimed.deadlineAt).toEqual(prepared.deadlineAt);
  await domain.settle(claimed, "accepted", "synthetic-provider-id");
  expect(await domain.claim("request", id)).toMatchObject({
    state: "accepted",
    payload: { id: "synthetic-provider-id" },
  });
  await expect(domain.settle(claimed, "accepted", "synthetic-provider-id")).rejects.toThrow(
    "lease_lost",
  );
  expect(await reviewOutreachDomain(db, "live").get("request", id)).toBeNull();
});
it("holds expired leases and provider ambiguity permanently without replay", async () => {
  await domain.prepare("request", id, identity, pending());
  const row = (await domain.claim("request", id))!;
  ms += 60001;
  await expect(domain.settle(row, "accepted", "synthetic")).rejects.toThrow("lease_lost");
  expect(await domain.claim("request", id)).toMatchObject({
    state: "manual_review",
    reason: "expired_send_lease",
    attempts: 1,
  });
  ms += 24 * 3600000;
  expect(await domain.claim("request", id)).toMatchObject({ state: "manual_review", attempts: 1 });
});
it("permits an explicit rejection retry only inside the unchanged first window", async () => {
  const first = await domain.prepare("request", id, identity, pending()),
    row = (await domain.claim("request", id))!;
  await domain.settle(row, "retry");
  expect(await domain.claim("request", id)).toBeNull();
  ms += 5 * 60000;
  const next = (await domain.claim("request", id))!;
  expect(next.firstAttemptAt).toEqual(first.firstAttemptAt);
  expect(next.message).toEqual(message);
  await domain.settle(next, "retry");
  ms += 23 * 3600000;
  expect(await domain.claim("request", id)).toMatchObject({
    state: "manual_review",
    reason: "original_send_window_expired",
  });
});
function invitation(token: string): ReviewInvitation {
  return {
    reference: "synthetic-order",
    email: "to@example.invalid",
    suggestedName: "Synthetic",
    colours: ["green"],
    uploadKey: token,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
    photosRequired: false,
  };
}
it("commits invitation and frozen outreach together and preserves the winning token under contention", async () => {
  const reviews = reviewDomain(db, "test");
  const results = await Promise.allSettled(
    Array.from({ length: 8 }, (_, index) => {
      const token = `synthetic-token-${index}`;
      return reviews.createInvitation(digest(token), invitation(token), {
        idempotencyKey: identity,
        payload: { ...pending(), message: { ...message, text: token, html: `<p>${token}</p>` } },
      });
    }),
  );
  expect(results.filter((row) => row.status === "fulfilled")).toHaveLength(1);
  const invites = await db.select().from(s.reviewInvitations),
    jobs = await db.select().from(s.reviewOutreachReceipts);
  expect(invites).toHaveLength(1);
  expect(jobs).toHaveLength(1);
  expect(invites[0].state).toBe("active");
  expect(digest(jobs[0].message!.text)).toBe(invites[0].tokenDigest);
});
it("rolls back invitation creation when durable outreach preparation fails", async () => {
  await expect(
    reviewDomain(db, "test").createInvitation(
      digest("synthetic-token"),
      invitation("synthetic-token"),
      {
        idempotencyKey: identity,
        payload: { ...pending(), message: { ...message, from: "" } },
      },
    ),
  ).rejects.toThrow("invalid_review_outreach_message");
  expect(await db.select().from(s.reviewInvitations)).toEqual([]);
  expect(await db.select().from(s.reviewOutreachReceipts)).toEqual([]);
});
it("does not revoke an existing human-created invitation while preparing automatic outreach", async () => {
  const reviews = reviewDomain(db, "test");
  await reviews.createInvitation(
    digest("original-human-token"),
    invitation("original-human-token"),
  );
  await expect(
    reviews.createInvitation(digest("automatic-token"), invitation("automatic-token"), {
      idempotencyKey: identity,
      payload: pending(),
    }),
  ).rejects.toThrow("current review invitation");
  const [row] = await db.select().from(s.reviewInvitations);
  expect(row.tokenDigest).toBe(digest("original-human-token"));
  expect(row.state).toBe("active");
  expect(await db.select().from(s.reviewOutreachReceipts)).toEqual([]);
});
function source(withCampaign = true, status: "accepted" | "pending" = "accepted") {
  const campaign = "2026-10-08",
    prefix = `smelt:review-refund-campaign:v1:test:${campaign}`,
    receipt: ReviewOutreachReceipt =
      status === "accepted"
        ? {
            status,
            id: "synthetic-provider-id",
            acceptedAt: new Date(ms).toISOString(),
            ...(withCampaign ? { campaign: prefix } : {}),
          }
        : { ...pending(), ...(withCampaign ? { campaign: prefix } : {}) };
  const snapshot = (key: string, logical: unknown): Snapshot =>
    ({
      key,
      logical,
      type: "string",
      expiresAt: null,
      observedAt: new Date(ms).toISOString(),
      unstable: false,
    }) as Snapshot;
  const rows = [snapshot(`smelt:review-outreach:v1:test:request:${id}`, receipt)];
  if (withCampaign && status === "accepted") {
    rows.push(
      snapshot(`${prefix}:request:${id}`, receipt),
      snapshot(`${prefix}:delivery:${id}`, {
        id: "synthetic-provider-id",
        status: "delivered",
        checkedAt: new Date(ms).toISOString(),
      }),
    );
  }
  return { rows, receipt, plan: planReviewOutreach(rows, "synthetic-archive") };
}
it("imports all linked receipt/delivery evidence exactly and retains original campaign idempotency", async () => {
  const { plan, receipt } = source();
  expect(plan.rejected).toEqual([]);
  expect(plan.records[0].receipts[0]).toMatchObject({
    idempotencyKey: `review-refund/2026-10-08/${id}`,
    firstAttemptAt: null,
    message: null,
  });
  expect(await applyReviewOutreachPlan(db, plan)).toEqual({
    inserted: 1,
    checkpointed: 0,
    reconciled: 0,
  });
  expect(await applyReviewOutreachPlan(db, plan)).toEqual({
    inserted: 0,
    checkpointed: 1,
    reconciled: 0,
  });
  expect(await verifyReviewOutreachPlan(db, plan)).toMatchObject({
    valid: true,
    receipts: 1,
    history: 2,
    mismatches: [],
  });
  expect((await domain.get("request", id))!.payload).toEqual(receipt);
  expect(await domain.claim("request", id)).toMatchObject({ state: "accepted", attempts: 0 });
});
it("imports original pending receipts only as held work without changing their raw DTO or clock", async () => {
  const { plan, receipt } = source(false, "pending");
  await applyReviewOutreachPlan(db, plan);
  expect((await domain.get("request", id))!.payload).toEqual(receipt);
  const row = (await domain.claim("request", id))!;
  expect(row).toMatchObject({
    state: "manual_review",
    attempts: 0,
    reason: "imported_ambiguous_delivery",
  });
  expect(new Date(row.firstAttemptAt!).toISOString()).toBe(new Date(ms).toISOString());
});
it("quarantines mismatched delivery links, unstable/unknown scopes and accepted resets", () => {
  const { rows, plan } = source();
  const bad = structuredClone(rows);
  (bad[2].logical as { id: string }).id = "different-provider-id";
  expect(planReviewOutreach(bad, "new").rejected).toHaveLength(1);
  bad[1].unstable = true;
  expect(planReviewOutreach(bad, "new").rejected.length).toBeGreaterThan(0);
  expect(planReviewOutreach(rows.slice(0, 1), "new", plan).rejected).toHaveLength(1);
});
it("detects post-import SQL writes instead of blessing the old checkpoint", async () => {
  const { plan } = source();
  await applyReviewOutreachPlan(db, plan);
  await domain.skip("request", digest("other-order"), `review-request/${digest("other-order")}`, {
    status: "skipped",
    reason: "invitation_exists",
    at: new Date().toISOString(),
  });
  expect((await verifyReviewOutreachPlan(db, plan)).valid).toBe(false);
  await expect(applyReviewOutreachPlan(db, plan)).rejects.toThrow();
});
