import { randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq, gt, isNotNull, lte, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as s from "./schema";
import { digest } from "../admin/store";
import { createAbandonedCartVoucher } from "../vouchers";
import type { CartCampaign, CampaignStatus, Message } from "../cartEmailSequence";
import type { FollowupLead } from "../checkout/checkoutFollowup";
import { cartGeneration, cartIdempotencyKey, cartReceiptId } from "../cartVoucherIds";
import { paymentObservationTime } from "./payment-observations";
type Database = PgDatabase<PgQueryResultHKT, typeof s>;
export type CartReceiptRow = typeof s.cartEmailReceipts.$inferSelect;
const WINDOW = 23 * 3600000,
  DAY = 86400000;
const validMessage = (message: Message) =>
  ["from", "to", "subject", "text", "html"].every(
    (key) =>
      typeof message[key as keyof Message] === "string" && message[key as keyof Message].length,
  );
export function cartEmailDomain(db: Database, environment: "live" | "test", clock?: () => Date) {
  const now = (tx: Database) =>
    clock ? Promise.resolve(clock().toISOString()) : paymentObservationTime(tx);
  const campaignWhere = (id: string) =>
    and(eq(s.cartCampaigns.environment, environment), eq(s.cartCampaigns.id, id));
  const receiptWhere = (id: string) =>
    and(eq(s.cartEmailReceipts.environment, environment), eq(s.cartEmailReceipts.id, id));
  const dueWhere = (id: string) =>
    and(
      eq(s.followupDue.environment, environment),
      eq(s.followupDue.kind, "customer"),
      eq(s.followupDue.id, id),
    );
  const suppressionWhere = (email: string) =>
    and(
      eq(s.cartSuppressions.environment, environment),
      eq(s.cartSuppressions.emailHash, digest(email)),
    );
  // Followup saves and cart mutations take the same lead lock. Suppression and
  // campaign locks always follow it, in that order, including unsubscribe.
  async function locks(tx: Database, id: string, email: string) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`followup/${environment}/lead/${id}`},0))`,
    );
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`cart-suppression/${environment}/${digest(email)}`},0))`,
    );
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`cart-campaign/${environment}/${id}`},0))`,
    );
  }
  async function schedule(tx: Database, id: string, at: number) {
    const value = { environment, kind: "customer" as const, id, dueAt: new Date(at).toISOString() };
    await tx
      .insert(s.followupDue)
      .values(value)
      .onConflictDoUpdate({
        target: [s.followupDue.environment, s.followupDue.kind, s.followupDue.id],
        set: { dueAt: value.dueAt },
      });
  }
  async function bound(tx: Database, generation: string, step: number) {
    const [binding] = await tx
      .select()
      .from(s.cartReceiptBindings)
      .where(
        and(
          eq(s.cartReceiptBindings.environment, environment),
          eq(s.cartReceiptBindings.generation, generation),
          eq(s.cartReceiptBindings.step, step),
        ),
      );
    if (!binding) return null;
    const [receipt] = await tx
      .select()
      .from(s.cartEmailReceipts)
      .where(receiptWhere(binding.receiptId));
    return receipt ?? null;
  }
  async function bind(tx: Database, generation: string, step: number, receipt: CartReceiptRow) {
    await tx
      .insert(s.cartReceiptBindings)
      .values({ environment, generation, step, receiptId: receipt.id });
    return receipt;
  }
  async function prepare(
    tx: Database,
    campaign: CartCampaign,
    generation: string,
    message: Message,
    at: string,
  ) {
    const existing = await bound(tx, generation, campaign.nextStep);
    if (existing) return existing;
    const id = cartReceiptId(environment, generation, campaign.nextStep);
    const [old] = await tx.select().from(s.cartEmailReceipts).where(receiptWhere(id));
    if (old) return bind(tx, generation, campaign.nextStep, old);
    const [occupied] = await tx
      .select()
      .from(s.cartEmailReceipts)
      .where(
        and(
          eq(s.cartEmailReceipts.environment, environment),
          eq(s.cartEmailReceipts.campaignId, campaign.id),
          eq(s.cartEmailReceipts.step, campaign.nextStep),
          gt(s.cartEmailReceipts.physicalExpiresAt, at),
        ),
      )
      .orderBy(desc(s.cartEmailReceipts.physicalExpiresAt))
      .limit(1);
    if (occupied) {
      // A previous generation's pending message may contain another email or
      // voucher. Its legacy idempotency slot is occupied, but that is never
      // permission to send the old frozen body under fresh consent.
      if (occupied.state !== "accepted" && occupied.state !== "manual_review") {
        const [held] = await tx
          .update(s.cartEmailReceipts)
          .set({
            state: "manual_review",
            reason: "previous_generation_unresolved",
            leaseToken: null,
            leaseUntil: null,
            availableAt: null,
          })
          .where(receiptWhere(occupied.id))
          .returning();
        return bind(tx, generation, campaign.nextStep, held);
      }
      return bind(tx, generation, campaign.nextStep, occupied);
    }
    if (!validMessage(message) || message.to !== campaign.email)
      throw Error("invalid_cart_email_message");
    const ms = Date.parse(at);
    const [row] = await tx
      .insert(s.cartEmailReceipts)
      .values({
        environment,
        id,
        campaignId: campaign.id,
        generation,
        step: campaign.nextStep,
        idempotencyKey: cartIdempotencyKey(campaign.id, campaign.nextStep),
        message,
        payload: { status: "pending", startedAt: ms, message },
        state: "queued",
        firstAttemptAt: at,
        deadlineAt: new Date(ms + WINDOW).toISOString(),
        availableAt: at,
        physicalExpiresAt: new Date(ms + 30 * DAY).toISOString(),
      })
      .returning();
    return bind(tx, generation, campaign.nextStep, row);
  }
  return {
    async get(id: string) {
      const [row] = await db
        .select()
        .from(s.cartCampaigns)
        .where(and(campaignWhere(id), gt(s.cartCampaigns.expiresAt, await now(db))));
      return row?.payload ?? null;
    },
    async suppressed(email: string) {
      const [row] = await db
        .select()
        .from(s.cartSuppressions)
        .where(suppressionWhere(email.trim().toLowerCase()));
      return row?.payload ?? null;
    },
    async create(lead: FollowupLead, messageFor: (campaign: CartCampaign) => Message) {
      return db.transaction(async (tx) => {
        await locks(tx, lead.id, lead.email);
        const at = await now(tx),
          ms = Date.parse(at);
        const [current] = await tx
          .select()
          .from(s.followupLeads)
          .where(
            and(
              eq(s.followupLeads.environment, environment),
              eq(s.followupLeads.id, lead.id),
              gt(s.followupLeads.expiresAt, at),
            ),
          );
        const [suppressed] = await tx
          .select()
          .from(s.cartSuppressions)
          .where(suppressionWhere(lead.email));
        if (
          !current ||
          current.payload.version !== lead.version ||
          current.payload.email !== lead.email ||
          !current.payload.marketingConsent ||
          suppressed
        )
          throw Error("cart_lead_changed_or_suppressed");
        const [old] = await tx.select().from(s.cartCampaigns).where(campaignWhere(lead.id));
        if (old && Date.parse(old.expiresAt) > ms) return old.payload;
        const [due] = await tx
          .select()
          .from(s.followupDue)
          .where(and(dueWhere(lead.id), lte(s.followupDue.dueAt, at)));
        const firstDue = current.payload.updatedAt + 3600000;
        if (!due || firstDue > ms || ms - firstDue >= WINDOW)
          throw Error("cart_campaign_not_due_or_window_expired");
        // Reusing a browser's lead ID after the old 30-day campaign has expired
        // creates a new generation; old accepted receipt identities never reset.
        if (old) await tx.delete(s.cartCampaigns).where(campaignWhere(lead.id));
        const voucher = createAbandonedCartVoucher(lead.email, lead.id, new Date(ms));
        const campaign: CartCampaign = {
          id: lead.id,
          email: lead.email,
          name: lead.name,
          cart: lead.cart,
          leadVersion: lead.version,
          createdAt: ms,
          updatedAt: ms,
          nextStep: 0,
          nextDue: ms,
          status: "active",
          recoveryToken: randomBytes(32).toString("base64url"),
          unsubscribeToken: randomBytes(32).toString("base64url"),
          voucher: voucher.reward,
        };
        const generation = cartGeneration(environment, campaign.id, campaign.createdAt);
        await tx.insert(s.voucherBodies).values({
          environment,
          id: voucher.id,
          amountMinor: 5000,
          payload: voucher.record,
          physicalExpiresAt: voucher.record.expiresAt,
        });
        await tx.insert(s.cartCampaigns).values({
          environment,
          id: lead.id,
          generation,
          payload: campaign,
          expiresAt: new Date(ms + 30 * DAY).toISOString(),
        });
        await tx.insert(s.cartLinks).values([
          {
            environment,
            kind: "recovery",
            tokenDigest: digest(campaign.recoveryToken),
            payload: lead.id,
            expiresAt: new Date(ms + 10 * DAY).toISOString(),
          },
          {
            environment,
            kind: "unsubscribe",
            tokenDigest: digest(campaign.unsubscribeToken),
            payload: { id: lead.id, email: lead.email },
            expiresAt: new Date(ms + 2 * 365 * DAY).toISOString(),
          },
        ]);
        await prepare(tx, campaign, generation, messageFor(campaign), at);
        await schedule(tx, lead.id, ms);
        return campaign;
      });
    },
    async stop(campaign: CartCampaign, status: Exclude<CampaignStatus, "active" | "completed">) {
      await db.transaction(async (tx) => {
        await locks(tx, campaign.id, campaign.email);
        const [row] = await tx.select().from(s.cartCampaigns).where(campaignWhere(campaign.id));
        if (row && row.generation !== cartGeneration(environment, campaign.id, campaign.createdAt))
          return;
        if (row?.payload.status === "active")
          await tx
            .update(s.cartCampaigns)
            .set({ payload: { ...row.payload, status, updatedAt: Date.parse(await now(tx)) } })
            .where(campaignWhere(campaign.id));
        await tx.delete(s.followupDue).where(dueWhere(campaign.id));
      });
    },
    async finalize(campaign: CartCampaign, step: number) {
      return db.transaction(async (tx) => {
        await locks(tx, campaign.id, campaign.email);
        const at = await now(tx),
          [row] = await tx
            .select()
            .from(s.cartCampaigns)
            .where(and(campaignWhere(campaign.id), gt(s.cartCampaigns.expiresAt, at)));
        if (!row) {
          await tx.delete(s.followupDue).where(dueWhere(campaign.id));
          return false;
        }
        if (
          row.generation !== cartGeneration(environment, campaign.id, campaign.createdAt) ||
          row.payload.status !== "active" ||
          row.payload.nextStep !== step
        )
          return false;
        const receipt = await bound(tx, row.generation, step);
        if (receipt?.state !== "accepted") throw Error("cart_step_not_durably_accepted");
        const ms = Date.parse(at),
          done = step === 2,
          nextDue = done ? ms : ms + (step === 0 ? 23 : 48) * 3600000;
        const payload: CartCampaign = {
          ...row.payload,
          updatedAt: ms,
          nextDue,
          nextStep: done ? row.payload.nextStep : ((step + 1) as CartCampaign["nextStep"]),
          status: done ? "completed" : "active",
        };
        await tx.update(s.cartCampaigns).set({ payload }).where(campaignWhere(campaign.id));
        if (done) await tx.delete(s.followupDue).where(dueWhere(campaign.id));
        else await schedule(tx, campaign.id, nextDue);
        return true;
      });
    },
    async claim(campaign: CartCampaign, lead: FollowupLead, message: Message) {
      return db.transaction(async (tx) => {
        await locks(tx, lead.id, lead.email);
        const at = await now(tx),
          ms = Date.parse(at),
          generation = cartGeneration(environment, campaign.id, campaign.createdAt);
        const [current] = await tx
          .select()
          .from(s.followupLeads)
          .where(
            and(
              eq(s.followupLeads.environment, environment),
              eq(s.followupLeads.id, lead.id),
              gt(s.followupLeads.expiresAt, at),
            ),
          );
        const [body] = await tx
          .select()
          .from(s.cartCampaigns)
          .where(and(campaignWhere(campaign.id), gt(s.cartCampaigns.expiresAt, at)));
        const [suppressed] = await tx
          .select()
          .from(s.cartSuppressions)
          .where(suppressionWhere(lead.email));
        const [due] = await tx
          .select()
          .from(s.followupDue)
          .where(and(dueWhere(lead.id), lte(s.followupDue.dueAt, at)));
        if (
          !current ||
          current.payload.version !== lead.version ||
          !current.payload.marketingConsent ||
          current.payload.email !== lead.email ||
          suppressed ||
          !due ||
          !body ||
          body.generation !== generation ||
          body.payload.email !== lead.email ||
          body.payload.status !== "active" ||
          body.payload.nextStep !== campaign.nextStep ||
          body.payload.nextDue > ms ||
          ms - body.payload.nextDue >= WINDOW
        )
          return null;
        const campaignPayload =
          body.payload.leadVersion !== current.payload.version
            ? {
                ...body.payload,
                name: current.payload.name,
                cart: current.payload.cart,
                leadVersion: current.payload.version,
                updatedAt: ms,
              }
            : body.payload;
        if (campaignPayload !== body.payload)
          await tx
            .update(s.cartCampaigns)
            .set({ payload: campaignPayload })
            .where(campaignWhere(campaign.id));
        const row = await prepare(tx, campaignPayload, generation, message, at);
        if (row.state === "accepted" || row.state === "manual_review") return row;
        const reason =
          row.state === "sending" && Date.parse(row.leaseUntil!) <= ms
            ? "expired_send_lease"
            : Date.parse(row.deadlineAt!) <= ms
              ? "original_send_window_expired"
              : Date.parse(row.physicalExpiresAt) <= ms
                ? "original_receipt_expired"
                : null;
        if (reason) {
          const [held] = await tx
            .update(s.cartEmailReceipts)
            .set({ state: "manual_review", reason, leaseToken: null, leaseUntil: null })
            .where(receiptWhere(row.id))
            .returning();
          return held;
        }
        if (row.state === "sending" || Date.parse(row.availableAt!) > ms) return null;
        const [claimed] = await tx
          .update(s.cartEmailReceipts)
          .set({
            state: "sending",
            attempts: row.attempts + 1,
            leaseToken: randomUUID(),
            leaseUntil: new Date(ms + 60000).toISOString(),
          })
          .where(receiptWhere(row.id))
          .returning();
        return claimed;
      });
    },
    async settle(
      row: CartReceiptRow,
      outcome: "accepted" | "retry" | "manual_review",
      providerId?: string,
      retryDelay = 5 * 60000,
    ) {
      if (outcome === "accepted" && !providerId) throw Error("cart_missing_provider_id");
      return db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`cart-receipt/${environment}/${row.id}`},0))`,
        );
        const at = await now(tx),
          ms = Date.parse(at);
        const [saved] = await tx
          .update(s.cartEmailReceipts)
          .set({
            state: outcome,
            leaseToken: null,
            leaseUntil: null,
            payload:
              outcome === "accepted"
                ? { status: "accepted", id: providerId!, acceptedAt: at }
                : outcome === "retry" && row.payload?.status === "pending"
                  ? { ...row.payload, failedAttempts: row.attempts }
                  : outcome === "manual_review"
                    ? { status: "manual", reason: "ambiguous_delivery", at }
                    : row.payload,
            providerId: outcome === "accepted" ? providerId! : null,
            availableAt: outcome === "retry" ? new Date(ms + retryDelay).toISOString() : null,
            reason:
              outcome === "retry"
                ? "explicit_provider_rejection"
                : outcome === "manual_review"
                  ? "ambiguous_provider_outcome"
                  : null,
          })
          .where(
            and(
              receiptWhere(row.id),
              eq(s.cartEmailReceipts.state, "sending"),
              eq(s.cartEmailReceipts.leaseToken, row.leaseToken!),
              gt(s.cartEmailReceipts.leaseUntil, at),
              gt(s.cartEmailReceipts.physicalExpiresAt, at),
            ),
          )
          .returning();
        if (!saved) throw Error("cart_email_lease_lost");
        return saved;
      });
    },
    async recovery(token: string) {
      const at = await now(db),
        [link] = await db
          .select()
          .from(s.cartLinks)
          .where(
            and(
              eq(s.cartLinks.environment, environment),
              eq(s.cartLinks.kind, "recovery"),
              eq(s.cartLinks.tokenDigest, digest(token)),
              gt(s.cartLinks.expiresAt, at),
            ),
          );
      if (!link || typeof link.payload !== "string") return null;
      const [row] = await db
        .select()
        .from(s.cartCampaigns)
        .where(and(campaignWhere(link.payload), gt(s.cartCampaigns.expiresAt, at)));
      const campaign = row?.payload;
      if (
        !campaign ||
        campaign.recoveryToken !== token ||
        campaign.status === "paid" ||
        Date.parse(campaign.voucher.expiresAt) <= Date.parse(at)
      )
        return null;
      return {
        email: campaign.email,
        name: campaign.name,
        cart: campaign.cart,
        voucher: campaign.voucher,
      };
    },
    async unsubscribe(token: string) {
      return db.transaction(async (tx) => {
        const at = await now(tx),
          [link] = await tx
            .select()
            .from(s.cartLinks)
            .where(
              and(
                eq(s.cartLinks.environment, environment),
                eq(s.cartLinks.kind, "unsubscribe"),
                eq(s.cartLinks.tokenDigest, digest(token)),
                gt(s.cartLinks.expiresAt, at),
              ),
            );
        if (!link || typeof link.payload === "string") return false;
        const target = link.payload;
        await locks(tx, target.id, target.email);
        await tx
          .insert(s.cartSuppressions)
          .values({
            environment,
            emailHash: digest(target.email),
            payload: { at, source: "customer" },
          })
          .onConflictDoNothing();
        const [body] = await tx.select().from(s.cartCampaigns).where(campaignWhere(target.id));
        if (body)
          await tx
            .update(s.cartCampaigns)
            .set({
              payload: { ...body.payload, status: "unsubscribed", updatedAt: Date.parse(at) },
            })
            .where(campaignWhere(target.id));
        await tx.delete(s.followupDue).where(dueWhere(target.id));
        return true;
      });
    },
    async cleanup() {
      return db.transaction(async (tx) => {
        const at = await now(tx);
        await tx
          .delete(s.cartCampaigns)
          .where(
            and(eq(s.cartCampaigns.environment, environment), lte(s.cartCampaigns.expiresAt, at)),
          );
        await tx
          .delete(s.cartLinks)
          .where(and(eq(s.cartLinks.environment, environment), lte(s.cartLinks.expiresAt, at)));
        await tx
          .delete(s.voucherBodies)
          .where(
            and(
              eq(s.voucherBodies.environment, environment),
              lte(s.voucherBodies.physicalExpiresAt, at),
            ),
          );
        await tx
          .delete(s.voucherRewards)
          .where(
            and(
              eq(s.voucherRewards.environment, environment),
              lte(s.voucherRewards.physicalExpiresAt, at),
            ),
          );
        await tx
          .update(s.cartEmailReceipts)
          .set({
            payload: null,
            message: null,
            state: sql`case when ${s.cartEmailReceipts.state} = 'accepted' then 'accepted' else 'manual_review' end`,
            leaseToken: null,
            leaseUntil: null,
            availableAt: null,
            reason: sql`case when ${s.cartEmailReceipts.state} = 'accepted' then ${s.cartEmailReceipts.reason} else 'original_receipt_expired' end`,
          })
          .where(
            and(
              eq(s.cartEmailReceipts.environment, environment),
              lte(s.cartEmailReceipts.physicalExpiresAt, at),
              isNotNull(s.cartEmailReceipts.payload),
            ),
          );
      });
    },
    async pruneMissingLead(id: string) {
      await db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`followup/${environment}/lead/${id}`},0))`,
        );
        const [lead] = await tx
          .select()
          .from(s.followupLeads)
          .where(
            and(
              eq(s.followupLeads.environment, environment),
              eq(s.followupLeads.id, id),
              gt(s.followupLeads.expiresAt, await now(tx)),
            ),
          );
        if (!lead) await tx.delete(s.followupDue).where(dueWhere(id));
      });
    },
  };
}
