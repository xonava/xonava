import { appendFileSync } from "node:fs"
import { expect, it } from "vitest"
import { FrameworkCoreError, OptimisticConcurrencyError, ValidationError, type FencingToken } from "@xonava/core/domain"
import { consumeInboxMessage, defineConsumer, deliverOutboxMessage, inboxClaimFence, outboxClaimFence, type InboxRecord, type OutboxDeliveryRecord } from "@xonava/core/events"
import type { BackoffPolicy } from "@xonava/core/resilience"
import { forAllAsync, scaledRuns } from "../../../core/src/__tests__/differential/harness.js"
import {
  EVENT_TYPE, HOUR, INBOX_KEYS, MINUTE, OPERATOR, OUTBOX_KEYS, POLICIES, PROVENANCE, T0, replayGrantFor, describeOps, generateOps, inboxRecordFor, inboxView, outboxRecordFor, outboxView, shrinkOps,
  ModelDelivery, type Behaviour, type DeliverySide, type Op, type TokenRef,
  PAST_RETENTION_MS, PRUNE_TTL_MS, inboxFenceOf, outboxFenceOf,
} from "./deliveryStoreDifferentialModel.js"
import { TIMING_SCALE } from "../../../core/src/__tests__/timing.js"

export { HOUR, MINUTE }

/** A real database behind the fenced delivery stores: everything the model also offers, plus isolation and diagnostics. */
export interface DeliveryDriver extends DeliverySide {
  /** Property-name suffix, e.g. "postgres". */
  label: string
  /** True when `InboxPort.acknowledge` runs the local mutation in a database transaction (PostgreSQL, MySQL); false for D1's batch. */
  transactionalAck: boolean
  /** Whether `consumeInboxMessage` can drive the inbox (needs the transactional acknowledge). */
  supportsConsume: boolean
  /** Deletes every delivery record and business effect. */
  reset(): Promise<void>
  /** Base run count of the sequential property at scale 1. */
  lifecycleRuns?: number
  /** Base run count of the concurrency properties at scale 1. */
  concurrencyRuns?: number
  /** Slow transports use short sequences. */
  light?: boolean
}

/** Coverage counters, printed when DELIVERY_STORE_DIFFERENTIAL_STATS is set. */
const COVERAGE = new Map<string, number>()
export function coverage(key: string): void { COVERAGE.set(key, (COVERAGE.get(key) ?? 0) + 1) }
export function printCoverage(label: string): void {
  const file = process.env.DELIVERY_STORE_DIFFERENTIAL_STATS
  if (file) appendFileSync(file, `${label} coverage ${JSON.stringify(Object.fromEntries([...COVERAGE].sort()))}\n`)
}

/** Generous per-test budget: a failing property shrinks. It grows with DIFFERENTIAL_SCALE like the case counts do. */
export const PROPERTY_TIMEOUT_MS = Math.ceil(300_000 * Math.max(1, scaledRuns(100) / 100) * TIMING_SCALE)

/** Stable text for an error, independent of the database driver: framework errors by code, everything else by name and message. */
export function classify(error: unknown, mutationMayFail = false): string {
  if (error instanceof FrameworkCoreError) return error.code
  if (mutationMayFail) return "MUTATION_FAILED"
  return `unexpected:${error instanceof Error ? `${error.name}:${error.message}` : String(error)}`
}

// ------------------------------------------------------------------------------------------------ one side

interface Ctx { side: DeliverySide; issued: Map<string, FencingToken[]> }
type Raw = { error: string } | { record: InboxRecord | OutboxDeliveryRecord | null; extra?: unknown }

const cellKey = (kind: "i" | "o", cell: number): string => `${kind}${cell}`

function remember(ctx: Ctx, kind: "i" | "o", cell: number, record: InboxRecord | OutboxDeliveryRecord | null): void {
  const fence = record === null ? null : kind === "i" ? inboxClaimFence(record as InboxRecord) : outboxClaimFence(record as OutboxDeliveryRecord)
  if (fence === null) return
  const list = ctx.issued.get(cellKey(kind, cell)) ?? []
  if (!list.some((known) => known.token === fence.token)) { list.push(fence); ctx.issued.set(cellKey(kind, cell), list) }
}

function fenceAt(kind: "i" | "o", cell: number, token: string): FencingToken {
  return kind === "i" ? inboxFenceOf(INBOX_KEYS[cell]!, token) : outboxFenceOf(OUTBOX_KEYS[cell]!, token)
}

/** The fence a call presents: the cell's own (latest, previous or bogus), or the live fence of ANOTHER cell (a foreign resource). */
function tokenFor(ctx: Ctx, kind: "i" | "o", cell: number, ref: TokenRef): FencingToken {
  const list = ctx.issued.get(cellKey(kind, cell)) ?? []
  switch (ref) {
    case "latest": return list[list.length - 1] ?? fenceAt(kind, cell, "no-token")
    case "previous": return list[list.length - 2] ?? fenceAt(kind, cell, "no-previous-token")
    case "bogus": return fenceAt(kind, cell, "bogus-token")
    case "foreign": {
      const cells = kind === "i" ? INBOX_KEYS.length : OUTBOX_KEYS.length
      for (let step = 1; step < cells; step++) { const other = ctx.issued.get(cellKey(kind, (cell + step) % cells)); if (other?.length) return other[other.length - 1]! }
      return fenceAt(kind, cell, "no-foreign-token")
    }
  }
}

const policyOf = (id: 0 | 1 | 2): BackoffPolicy => { const [maxAttempts, delay] = POLICIES[id]!; return { maxAttempts, initialDelayMs: delay, backoffMultiplier: 1, maxDelayMs: delay, jitter: "none" } }

async function failure(behaviour: Behaviour): Promise<void> {
  if (behaviour === "transient") throw new Error("down")
  if (behaviour === "permanent") throw new ValidationError("bad message")
  if (behaviour === "frameworkTransient") throw new OptimisticConcurrencyError()
}

async function perform(ctx: Ctx, op: Exclude<Op, { t: "advance" } | { t: "prune" }>, index: number): Promise<Raw> {
  const { side } = ctx
  const ikey = (cell: number) => INBOX_KEYS[cell]!
  const okey = (cell: number) => OUTBOX_KEYS[cell]!
  switch (op.t) {
    case "observe": return { record: await side.inbox.observe(inboxRecordFor(op.cell, op.valid)) }
    case "claim": return { record: await side.inbox.claim(ikey(op.cell), op.owner, op.leaseMs, op.maxAttempts) }
    case "renew": return { record: await side.inbox.renew(ikey(op.cell), tokenFor(ctx, "i", op.cell, op.token), op.leaseMs) }
    case "ack": {
      const done = await side.acknowledgeWithEffect(ikey(op.cell), tokenFor(ctx, "i", op.cell, op.token), `e${index}`, op.failMutation)
      return { record: done.record, extra: done.result }
    }
    case "retry": return { record: await side.inbox.scheduleRetry(ikey(op.cell), tokenFor(ctx, "i", op.cell, op.token), op.code, op.delayMs, op.maxAttempts) }
    case "deadLetter": return { record: await side.inbox.deadLetter(ikey(op.cell), tokenFor(ctx, "i", op.cell, op.token), op.code) }
    case "replay": {
      const reason = op.variant === "emptyReason" ? "" : op.variant === "longReason" ? "x".repeat(1025) : op.reason
      // "unauthorized" presents a forged, structurally identical grant (never issued by core).
      const grant = op.variant === "unauthorized" ? ({ ...replayGrantFor(ikey(op.cell)) }) as never : replayGrantFor(ikey(op.cell))
      return { record: await side.inbox.replay(ikey(op.cell), { requestedBy: OPERATOR, reason, grant, validateReplayEligibility: () => { if (op.variant === "ineligible") throw new Error("ineligible") } }) }
    }
    case "consume": {
      const key = ikey(op.cell)
      const [maxAttempts, delay] = POLICIES[op.policy]!
      const consumer = defineConsumer({ key: key.consumerKey, definitionVersion: 1, eventType: EVENT_TYPE, acceptedPayloadVersions: [1], authority: "event-provenance", retry: { maxAttempts, delayMs: () => delay }, backoff: policyOf(op.policy), transaction: { mode: "required" } })
      const envelope = { format: "framework.event", formatVersion: 1, messageId: key.messageId, eventType: EVENT_TYPE, payloadVersion: op.version, occurredAt: new Date(T0).toISOString(), scope: { kind: "system" }, scopeId: key.scopeId, correlationId: "corr-1", producer: { service: "orders" }, provenance: PROVENANCE, payload: { cell: op.cell } } as never
      const done = await consumeInboxMessage({
        inbox: side.inbox, envelope, consumer, owner: "consumer", leaseMs: op.leaseMs, now: () => new Date(T0), random: () => 0.5,
        handle: async ({ transaction }) => { await side.writeEffect(transaction, `e${index}`); await failure(op.handler); return `r${index}` },
      })
      return { record: done.record, extra: { outcome: done.outcome, result: done.result } }
    }
    case "append": return { record: await side.outbox.append(outboxRecordFor(op.cell, op.variant)) }
    case "oclaim": return { record: await side.outbox.claim(okey(op.cell), op.owner, op.leaseMs, op.maxAttempts) }
    case "publish": return { record: await side.outbox.markPublished(okey(op.cell), tokenFor(ctx, "o", op.cell, op.token)) }
    case "ofail": return { record: await side.outbox.recordFailure(okey(op.cell), tokenFor(ctx, "o", op.cell, op.token), op.code, op.delayMs, op.maxAttempts) }
    case "deliver": {
      const done = await deliverOutboxMessage({ store: side.outbox, publisher: { publish: () => failure(op.publisher) }, key: okey(op.cell), owner: "relay", leaseMs: op.leaseMs, retry: policyOf(op.policy), random: () => 0.5 })
      return { record: done.record, extra: { outcome: done.outcome } }
    }
  }
}

const isInboxOp = (op: Op): boolean => ["observe", "claim", "renew", "ack", "retry", "deadLetter", "replay", "consume"].includes(op.t)

async function readCell(ctx: Ctx, kind: "i" | "o", cell: number): Promise<InboxRecord | OutboxDeliveryRecord | null> {
  const record = kind === "i" ? await ctx.side.inbox.get(INBOX_KEYS[cell]!) : await ctx.side.outbox.get(OUTBOX_KEYS[cell]!)
  remember(ctx, kind, cell, record)
  return record
}

function viewOf(ctx: Ctx, kind: "i" | "o", cell: number, record: InboxRecord | OutboxDeliveryRecord | null): unknown {
  const tokenIndex = (token: string): number => (ctx.issued.get(cellKey(kind, cell)) ?? []).findIndex((known) => known.token === token)
  return kind === "i" ? inboxView(record as InboxRecord | null, tokenIndex) : outboxView(record as OutboxDeliveryRecord | null, tokenIndex)
}

/** Runs one op on a side. Returns what the caller observed and the touched record as it is stored afterwards. */
async function step(ctx: Ctx, op: Op, index: number): Promise<{ outcome: string; after: string }> {
  if (op.t === "advance") { await ctx.side.advance(op.ms); return { outcome: "advanced", after: "" } }
  if (op.t === "prune") {
    const result = op.target === "i" ? await ctx.side.inbox.prune({ processedTtlMs: PRUNE_TTL_MS }) : await ctx.side.outbox.prune({ publishedTtlMs: PRUNE_TTL_MS })
    const cells = op.target === "i" ? INBOX_KEYS.length : OUTBOX_KEYS.length
    const after: unknown[] = []
    for (let cell = 0; cell < cells; cell++) after.push(viewOf(ctx, op.target, cell, await readCell(ctx, op.target, cell)))
    return { outcome: JSON.stringify(result), after: JSON.stringify(after) }
  }
  const kind = isInboxOp(op) ? "i" : "o"
  let raw: Raw
  try { raw = await perform(ctx, op, index) } catch (error) { raw = { error: classify(error, op.t === "ack" && op.failMutation) } }
  const stored = await readCell(ctx, kind, op.cell)
  if ("record" in raw) remember(ctx, kind, op.cell, raw.record)
  const outcome = "error" in raw ? { error: raw.error } : { record: viewOf(ctx, kind, op.cell, raw.record), extra: raw.extra }
  return { outcome: JSON.stringify(outcome), after: JSON.stringify(viewOf(ctx, kind, op.cell, stored)) }
}

function summary(outcome: string): string {
  const parsed = JSON.parse(outcome) as { error?: string; record?: { state?: string } | null; extra?: { outcome?: string } }
  if (parsed.error !== undefined) return `error ${parsed.error}`
  return `${parsed.extra?.outcome ?? "ok"}${parsed.record?.state ? ` -> ${parsed.record.state}` : ""}`
}

export async function runSequence(driver: DeliveryDriver, ops: Op[]): Promise<void> {
  await driver.reset()
  const model = new ModelDelivery()
  const reference: Ctx = { side: model, issued: new Map() }
  const real: Ctx = { side: driver, issued: new Map() }
  for (let index = 0; index < ops.length; index++) {
    const op = ops[index]!
    const expected = await step(reference, op, index)
    const actual = await step(real, op, index)
    if (op.t === "prune") coverage(`prune/${op.target}/${(JSON.parse(expected.outcome) as { deleted: number }).deleted > 0 ? "deleted" : "none"}`)
    else if (op.t !== "advance") coverage(`${op.t}/${summary(expected.outcome)}`)
    if (expected.outcome !== actual.outcome) throw new Error(`op ${index} (${JSON.stringify(op)}): outcome differs\n  model: ${expected.outcome}\n  store: ${actual.outcome}`)
    if (expected.after !== actual.after) throw new Error(`op ${index} (${JSON.stringify(op)}): stored record differs\n  model: ${expected.after}\n  store: ${actual.after}`)
  }
  for (let cell = 0; cell < INBOX_KEYS.length; cell++) {
    const [a, b] = [viewOf(reference, "i", cell, await readCell(reference, "i", cell)), viewOf(real, "i", cell, await readCell(real, "i", cell))]
    if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`final inbox cell ${cell} differs\n  model: ${JSON.stringify(a)}\n  store: ${JSON.stringify(b)}`)
  }
  for (let cell = 0; cell < OUTBOX_KEYS.length; cell++) {
    const [a, b] = [viewOf(reference, "o", cell, await readCell(reference, "o", cell)), viewOf(real, "o", cell, await readCell(real, "o", cell))]
    if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`final outbox cell ${cell} differs\n  model: ${JSON.stringify(a)}\n  store: ${JSON.stringify(b)}`)
  }
  expect(await driver.effects(), "committed business effects").toEqual(await model.effects())
}

/** Registers the sequential delivery differential for a driver. */
export function defineDeliveryDifferential(driver: DeliveryDriver): void {
  it(`inbox and outbox delivery sequences match the core state machines (${driver.label})`, async () => {
    await forAllAsync(`delivery store differential (${driver.label})`, (rng) => generateOps(rng, driver.light ? { min: 10, max: 20, consume: driver.supportsConsume } : { min: 24, max: 60, consume: driver.supportsConsume }), (ops) => runSequence(driver, ops), {
      runs: driver.lifecycleRuns ?? 60, shrink: shrinkOps, describe: describeOps, maxShrinkSteps: 150,
    })
  }, PROPERTY_TIMEOUT_MS)
}

// ------------------------------------------------------------------------------------------------ regressions

/** Deterministic cases for the properties of the fenced state machine that matter most; each fails if the property is lost. */
export function defineDeliveryRegressions(driver: DeliveryDriver): void {
  const key = INBOX_KEYS[0]!
  const okey = OUTBOX_KEYS[0]!

  it(`a failed acknowledgement mutation leaves neither the effect nor the transition (${driver.label})`, async () => {
    await driver.reset()
    await driver.inbox.observe(inboxRecordFor(0))
    const claimed = (await driver.inbox.claim(key, "w1", 5 * MINUTE))!
    await expect(driver.acknowledgeWithEffect(key, inboxClaimFence(claimed)!, "bad", true)).rejects.toThrow()
    expect(await driver.effects()).toEqual([])
    expect(await driver.inbox.get(key)).toMatchObject({ state: "claimed", attempt: 1, claim: { token: claimed.claim!.token } })
    const done = await driver.acknowledgeWithEffect(key, inboxClaimFence(claimed)!, "good", false)
    expect(done).toMatchObject({ result: "good", record: { state: "processed", claim: null } })
    expect(await driver.effects()).toEqual(["good"])
    await expect(driver.acknowledgeWithEffect(key, inboxClaimFence(claimed)!, "again", false)).rejects.toMatchObject({ code: "STALE_CLAIM" })
    expect(await driver.effects()).toEqual(["good"])
  })

  it(`a lease that lapses on the database clock is taken over and the old token is fenced (${driver.label})`, async () => {
    await driver.reset()
    await driver.inbox.observe(inboxRecordFor(0))
    const first = (await driver.inbox.claim(key, "w1", 5 * MINUTE))!
    expect(await driver.inbox.claim(key, "w2", 5 * MINUTE)).toBeNull()
    await driver.advance(5 * MINUTE)
    const second = (await driver.inbox.claim(key, "w2", 5 * MINUTE))!
    expect(second).toMatchObject({ attempt: 2, claim: { owner: "w2" } })
    expect(second.claim!.token).not.toBe(first.claim!.token)
    await expect(driver.inbox.renew(key, inboxClaimFence(first)!, MINUTE)).rejects.toMatchObject({ code: "STALE_CLAIM" })
    await expect(driver.acknowledgeWithEffect(key, inboxClaimFence(first)!, "late", false)).rejects.toMatchObject({ code: "STALE_CLAIM" })
    expect(await driver.effects()).toEqual([])
  })

  it(`a claim released at shutdown keeps its attempt, is free at once and fences the old token (${driver.label})`, async () => {
    await driver.reset()
    await driver.inbox.observe(inboxRecordFor(0))
    const held = (await driver.inbox.claim(key, "w1", 5 * MINUTE))!
    await expect(driver.inbox.release!(key, inboxFenceOf(key, "forged"))).rejects.toMatchObject({ code: "STALE_CLAIM" })
    expect(await driver.inbox.release!(key, inboxClaimFence(held)!)).toMatchObject({ state: "pending", attempt: 0, claim: null })
    const taken = (await driver.inbox.claim(key, "w2", 5 * MINUTE))!
    expect(taken).toMatchObject({ attempt: 1, claim: { owner: "w2" } })
    await expect(driver.inbox.release!(key, inboxClaimFence(held)!)).rejects.toMatchObject({ code: "STALE_CLAIM" })
    await expect(driver.inbox.renew(key, inboxClaimFence(held)!, MINUTE)).rejects.toMatchObject({ code: "STALE_CLAIM" })

    await driver.outbox.append(outboxRecordFor(0))
    let claim = (await driver.outbox.claim(okey, "r1", 5 * MINUTE))!
    for (let deploy = 0; deploy < 5; deploy++) {
      await expect(driver.outbox.release!(okey, outboxClaimFence(claim)!)).resolves.toMatchObject({ state: "pending", attempt: 0, claim: null })
      await expect(driver.outbox.markPublished(okey, outboxClaimFence(claim)!)).rejects.toMatchObject({ code: "STALE_CLAIM" })
      claim = (await driver.outbox.claim(okey, `r${deploy + 2}`, 5 * MINUTE, 2))!
      expect(claim).toMatchObject({ state: "claimed", attempt: 1 })
    }
    await driver.outbox.recordFailure(okey, outboxClaimFence(claim)!, "E", 0, 5)
    const second = (await driver.outbox.claim(okey, "r9", 5 * MINUTE))!
    expect(await driver.outbox.release!(okey, outboxClaimFence(second)!)).toMatchObject({ state: "retry_scheduled", attempt: 1, claim: null })
    // Due at once, so the due index and the claim both reach it.
    expect((await driver.outbox.listDue!({ now: new Date(Date.now() + 1_000), limit: 10 })).map((record) => record.envelope.messageId)).toEqual([okey.messageId])
    expect(await driver.outbox.claim(okey, "r10", MINUTE)).toMatchObject({ state: "claimed", attempt: 2 })
  })

  it(`an operation on a record that was never observed or appended is a conflict (${driver.label})`, async () => {
    await driver.reset()
    const unseen = INBOX_KEYS[3]!
    await expect(driver.inbox.claim(unseen, "w1", MINUTE)).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(driver.inbox.renew(unseen, inboxFenceOf(unseen, "t"), MINUTE)).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(driver.acknowledgeWithEffect(unseen, inboxFenceOf(unseen, "t"), "none", false)).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(driver.inbox.scheduleRetry(unseen, inboxFenceOf(unseen, "t"), "E", 0, 3)).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(driver.inbox.deadLetter(unseen, inboxFenceOf(unseen, "t"), "E")).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(driver.inbox.replay(unseen, { requestedBy: OPERATOR, reason: "r", grant: replayGrantFor(unseen), validateReplayEligibility: () => undefined })).rejects.toMatchObject({ code: "CONFLICT" })
    expect(await driver.inbox.get(unseen)).toBeNull()
    const unsent = OUTBOX_KEYS[3]!
    await expect(driver.outbox.claim(unsent, "w1", MINUTE)).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(driver.outbox.markPublished(unsent, outboxFenceOf(unsent, "t"))).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(driver.outbox.recordFailure(unsent, outboxFenceOf(unsent, "t"), "E", 0, 3)).rejects.toMatchObject({ code: "CONFLICT" })
    expect(await driver.outbox.get(unsent)).toBeNull()
  })

  it(`a crashed final attempt dead-letters at the next claim instead of starting another (${driver.label})`, async () => {
    await driver.reset()
    await driver.outbox.append(outboxRecordFor(0))
    const claimed = (await driver.outbox.claim(okey, "relay", 5 * MINUTE, 1))!
    expect(claimed).toMatchObject({ state: "claimed", attempt: 1 })
    await driver.advance(5 * MINUTE)
    const dead = await driver.outbox.claim(okey, "relay", 5 * MINUTE, 1)
    expect(dead).toMatchObject({ state: "dead_lettered", attempt: 1, claim: null, lastFailure: { code: "LEASE_EXPIRED" } })
    await expect(driver.outbox.markPublished(okey, outboxClaimFence(claimed)!)).rejects.toMatchObject({ code: "STALE_CLAIM" })
    expect(await driver.outbox.claim(okey, "relay", 5 * MINUTE, 1)).toBeNull()
  })

  it(`a retry is not claimable until its delay has passed, and a dead-lettered inbox record replays under a new generation (${driver.label})`, async () => {
    await driver.reset()
    await driver.inbox.observe(inboxRecordFor(0))
    const claimed = (await driver.inbox.claim(key, "w1", 5 * MINUTE))!
    const retry = await driver.inbox.scheduleRetry(key, inboxClaimFence(claimed)!, "BROKER_DOWN", HOUR, 2)
    expect(retry).toMatchObject({ state: "retry_scheduled", claim: null, lastFailure: { code: "BROKER_DOWN", retryable: true } })
    expect(await driver.inbox.claim(key, "w2", 5 * MINUTE)).toBeNull()
    await driver.advance(HOUR)
    const again = (await driver.inbox.claim(key, "w2", 5 * MINUTE, 2))!
    expect(again).toMatchObject({ state: "claimed", attempt: 2 })
    expect(again.nextAttemptAt).toBeUndefined()
    const dead = await driver.inbox.scheduleRetry(key, inboxClaimFence(again)!, "BROKER_DOWN", 0, 2)
    expect(dead).toMatchObject({ state: "dead_lettered", history: [{ generation: 0, terminalState: "dead_lettered", failure: { code: "BROKER_DOWN", retryable: false } }] })
    const replayed = await driver.inbox.replay(key, { requestedBy: OPERATOR, reason: "fixed", grant: replayGrantFor(key), validateReplayEligibility: () => undefined })
    expect(replayed).toMatchObject({ state: "pending", attempt: 0, replayGeneration: 1, replay: { kind: "replayed", replayGeneration: 1, reason: "fixed" }, history: [{ generation: 0 }] })
  })

  if (!driver.transactionalAck) {
    it(`the generic acknowledge is refused on a backend without transactions and changes nothing (${driver.label})`, async () => {
      await driver.reset()
      await driver.inbox.observe(inboxRecordFor(0))
      const claimed = (await driver.inbox.claim(key, "w1", 5 * MINUTE))!
      expect(() => driver.inbox.acknowledge(key, inboxClaimFence(claimed)!, async () => "x")).toThrowError(expect.objectContaining({ code: "CONFIGURATION_ERROR" }))
      expect(await driver.inbox.get(key)).toMatchObject({ state: "claimed", claim: { token: claimed.claim!.token } })
    })
  }
}

// ------------------------------------------------------------------------------------------------ driver helper

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/

/** Translates every ISO timestamp of a stored record `deltaMs` into the past (the effect of the database clock moving forward). */
export function shiftTimestamps(value: unknown, deltaMs: number): unknown {
  if (typeof value === "string") return ISO.test(value) ? new Date(Date.parse(value) - deltaMs).toISOString() : value
  if (Array.isArray(value)) return value.map((member) => shiftTimestamps(member, deltaMs))
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, member]) => [name, shiftTimestamps(member, deltaMs)]))
  return value
}

/**
 * Directed delivery-retention scenarios on the real database: which records prune deletes and keeps, what a pruned key
 * means afterwards, the batch limit, and request validation.
 */
export function defineDeliveryPruneScenarios(driver: DeliveryDriver): void {
  const okey = (cell: number) => OUTBOX_KEYS[cell]!
  const ikey = (cell: number) => INBOX_KEYS[cell]!
  const published = async (cell: number) => {
    await driver.outbox.append(outboxRecordFor(cell))
    const claimed = await driver.outbox.claim(okey(cell), "w1", MINUTE)
    await driver.outbox.markPublished(okey(cell), outboxClaimFence(claimed!)!)
  }
  const processed = async (cell: number) => {
    await driver.inbox.observe(inboxRecordFor(cell))
    const claimed = await driver.inbox.claim(ikey(cell), "w1", MINUTE)
    await driver.acknowledgeWithEffect(ikey(cell), inboxClaimFence(claimed!)!, `effect-${cell}`, false)
  }

  it(`outbox prune deletes only published records past retention (${driver.label})`, async () => {
    await driver.reset()
    await published(0)
    await driver.outbox.append(outboxRecordFor(1))
    const failing = await driver.outbox.append(outboxRecordFor(2)).then(() => driver.outbox.claim(okey(2), "w1", MINUTE))
    await driver.outbox.recordFailure(okey(2), outboxClaimFence(failing!)!, "BROKER_DOWN", 0, 1)
    await driver.outbox.append(outboxRecordFor(3)).then(() => driver.outbox.claim(okey(3), "w1", MINUTE))
    await driver.advance(PAST_RETENTION_MS)
    expect(await driver.outbox.prune({ publishedTtlMs: PRUNE_TTL_MS })).toEqual({ deleted: 1 })
    expect(await driver.outbox.get(okey(0))).toBeNull()
    expect((await driver.outbox.get(okey(1)))?.state).toBe("pending")
    expect((await driver.outbox.get(okey(2)))?.state).toBe("dead_lettered")
    expect((await driver.outbox.get(okey(3)))?.state).toBe("claimed")
    expect(await driver.outbox.prune({ publishedTtlMs: PRUNE_TTL_MS })).toEqual({ deleted: 0 })
    // Appending a pruned message id again starts a new delivery.
    expect((await driver.outbox.append(outboxRecordFor(0))).state).toBe("pending")
  }, PROPERTY_TIMEOUT_MS)

  it(`outbox prune keeps records published within retention (${driver.label})`, async () => {
    await driver.reset()
    await published(0)
    await driver.advance(HOUR)
    expect(await driver.outbox.prune({ publishedTtlMs: PRUNE_TTL_MS })).toEqual({ deleted: 0 })
    expect(await driver.outbox.prune({ publishedTtlMs: 2 * HOUR })).toEqual({ deleted: 0 })
    expect(await driver.outbox.prune({ publishedTtlMs: 30 * MINUTE })).toEqual({ deleted: 1 })
  }, PROPERTY_TIMEOUT_MS)

  it(`inbox prune deletes only processed records past retention, never dead-lettered ones (${driver.label})`, async () => {
    await driver.reset()
    await processed(0)
    await driver.inbox.observe(inboxRecordFor(1))
    const doomed = await driver.inbox.observe(inboxRecordFor(2)).then(() => driver.inbox.claim(ikey(2), "w1", MINUTE))
    await driver.inbox.deadLetter(ikey(2), inboxClaimFence(doomed!)!, "POISON")
    await driver.advance(PAST_RETENTION_MS)
    await processed(3)
    expect(await driver.inbox.prune({ processedTtlMs: PRUNE_TTL_MS })).toEqual({ deleted: 1 })
    expect(await driver.inbox.get(ikey(0))).toBeNull()
    expect((await driver.inbox.get(ikey(1)))?.state).toBe("pending")
    expect((await driver.inbox.get(ikey(2)))?.state).toBe("dead_lettered")
    expect((await driver.inbox.get(ikey(3)))?.state).toBe("processed")
    // A message observed again after its record is pruned is no longer deduplicated.
    expect((await driver.inbox.observe(inboxRecordFor(0))).state).toBe("pending")
  }, PROPERTY_TIMEOUT_MS)

  it(`delivery prune deletes at most limit records per call (${driver.label})`, async () => {
    await driver.reset()
    for (const cell of [0, 1, 2]) await published(cell)
    await driver.advance(PAST_RETENTION_MS)
    expect(await driver.outbox.prune({ publishedTtlMs: PRUNE_TTL_MS, limit: 2 })).toEqual({ deleted: 2 })
    expect(await driver.outbox.prune({ publishedTtlMs: PRUNE_TTL_MS, limit: 2 })).toEqual({ deleted: 1 })
    expect(await driver.outbox.prune({ publishedTtlMs: PRUNE_TTL_MS, limit: 2 })).toEqual({ deleted: 0 })
  }, PROPERTY_TIMEOUT_MS)

  it(`delivery prune refuses invalid requests without deleting (${driver.label})`, async () => {
    await driver.reset()
    await published(0)
    await processed(0)
    await driver.advance(PAST_RETENTION_MS)
    await expect(driver.outbox.prune({ publishedTtlMs: 0 })).rejects.toMatchObject({ code: "CONFIGURATION_ERROR" })
    await expect(driver.outbox.prune({ publishedTtlMs: PRUNE_TTL_MS, limit: 0 })).rejects.toMatchObject({ code: "CONFIGURATION_ERROR" })
    await expect(driver.inbox.prune({ processedTtlMs: PRUNE_TTL_MS - 1 })).rejects.toMatchObject({ code: "CONFIGURATION_ERROR" })
    expect(await driver.outbox.get(okey(0))).not.toBeNull()
    expect(await driver.inbox.get(ikey(0))).not.toBeNull()
  }, PROPERTY_TIMEOUT_MS)
}

/**
 * Due discovery (`listDue`): the same records and the same order on every database. Only pending and retry_scheduled records whose
 * `nextAttemptAt` has come are returned, oldest due first (a record with no `nextAttemptAt` first), at most `limit`; it claims nothing.
 */
export function defineDeliveryDueScenarios(driver: DeliveryDriver): void {
  const outboxIds = (records: readonly OutboxDeliveryRecord[]) => records.map((record) => `${record.scopeId}/${record.envelope.messageId}`)
  const outboxId = (cell: number) => `${OUTBOX_KEYS[cell]!.scopeId}/${OUTBOX_KEYS[cell]!.messageId}`
  const inboxIds = (records: readonly InboxRecord[]) => records.map((record) => `${record.scopeId}/${record.consumerKey}/${record.messageId}`)
  const inboxId = (cell: number) => `${INBOX_KEYS[cell]!.scopeId}/${INBOX_KEYS[cell]!.consumerKey}/${INBOX_KEYS[cell]!.messageId}`
  it(`outbox listDue returns the due pending and retry_scheduled deliveries oldest first (${driver.label})`, async () => {
    await driver.reset()
    for (const cell of [0, 1, 2, 3]) await driver.outbox.append(outboxRecordFor(cell))
    const claimed = await driver.outbox.claim(OUTBOX_KEYS[1]!, "w1", MINUTE)
    const soon = await driver.outbox.claim(OUTBOX_KEYS[2]!, "w1", MINUTE)
    await driver.outbox.recordFailure(OUTBOX_KEYS[2]!, outboxClaimFence(soon!)!, "BROKER_DOWN", 10 * MINUTE, 3)
    const later = await driver.outbox.claim(OUTBOX_KEYS[3]!, "w1", MINUTE)
    await driver.outbox.recordFailure(OUTBOX_KEYS[3]!, outboxClaimFence(later!)!, "BROKER_DOWN", 2 * HOUR, 3)
    expect(claimed?.state).toBe("claimed")
    const now = new Date()
    // Now: only the untried delivery (cell 1 is claimed, cell 2 retries in ten minutes, cell 3 in two hours).
    expect(outboxIds(await driver.outbox.listDue!({ limit: 10, now }))).toEqual([outboxId(0)])
    // An hour on: the untried one first (no nextAttemptAt), then the ten-minute retry.
    expect(outboxIds(await driver.outbox.listDue!({ limit: 10, now: new Date(now.getTime() + HOUR) }))).toEqual([outboxId(0), outboxId(2)])
    // Three hours on: both retries, the earlier due time first.
    expect(outboxIds(await driver.outbox.listDue!({ limit: 10, now: new Date(now.getTime() + 3 * HOUR) }))).toEqual([outboxId(0), outboxId(2), outboxId(3)])
    expect(await driver.outbox.listDue!({ limit: 2, now: new Date(now.getTime() + 3 * HOUR) })).toHaveLength(2)
    // Discovery claims nothing, and published records leave the due set.
    expect((await driver.outbox.get(OUTBOX_KEYS[0]!))?.state).toBe("pending")
    const claim = await driver.outbox.claim(OUTBOX_KEYS[0]!, "w1", MINUTE)
    await driver.outbox.markPublished(OUTBOX_KEYS[0]!, outboxClaimFence(claim!)!)
    expect(outboxIds(await driver.outbox.listDue!({ limit: 10, now: new Date(now.getTime() + 3 * HOUR) }))).toEqual([outboxId(2), outboxId(3)])
    await expect(driver.outbox.listDue!({ limit: 0 })).rejects.toThrow()
  }, PROPERTY_TIMEOUT_MS)

  it(`inbox listDue returns the due pending and retry_scheduled records oldest first (${driver.label})`, async () => {
    await driver.reset()
    for (const cell of [0, 1, 2]) await driver.inbox.observe(inboxRecordFor(cell))
    const claimed = await driver.inbox.claim(INBOX_KEYS[1]!, "w1", MINUTE)
    const retrying = await driver.inbox.claim(INBOX_KEYS[2]!, "w1", MINUTE)
    await driver.inbox.scheduleRetry(INBOX_KEYS[2]!, inboxClaimFence(retrying!)!, "HANDLER_FAILED", 10 * MINUTE, 3)
    expect(claimed?.state).toBe("claimed")
    const now = new Date()
    expect(inboxIds(await driver.inbox.listDue!({ limit: 10, now }))).toEqual([inboxId(0)])
    expect(inboxIds(await driver.inbox.listDue!({ limit: 10, now: new Date(now.getTime() + HOUR) }))).toEqual([inboxId(0), inboxId(2)])
    expect(await driver.inbox.listDue!({ limit: 1, now: new Date(now.getTime() + HOUR) })).toHaveLength(1)
    expect((await driver.inbox.get(INBOX_KEYS[0]!))?.state).toBe("pending")
    await expect(driver.inbox.listDue!({ limit: 1001 })).rejects.toThrow()
  }, PROPERTY_TIMEOUT_MS)
}
