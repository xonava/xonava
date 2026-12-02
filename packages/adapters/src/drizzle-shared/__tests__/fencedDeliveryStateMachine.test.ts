import { describe, expect, it } from "vitest"
import { createDrizzleD1InboxStore, createDrizzleD1OutboxStore } from "../../drizzle-d1/drizzleInboxStore"
import { createDrizzlePgInboxStore } from "../../drizzle-pg/drizzleInboxStore"
import { ConfigurationError, ForbiddenError, encodeExecutionScopeId } from "@xonava/core/domain"
import { createAuthorizedExecutionPlan } from "@xonava/core/security"
import { inboxClaimFence, issueReplayGrant, outboxClaimFence, type InboxKey, type InboxRecord, type OutboxDeliveryKey, type OutboxDeliveryRecord } from "@xonava/core/events"
import type { AtomicRecordBackend } from "../fencedDeliveryStateMachine"

class MemoryBackend<K, R> implements AtomicRecordBackend<K, R> {
  transactional = true
  now = new Date("2026-09-11T00:00:00.000Z")
  private token = 0
  private readonly rows = new Map<string, R>()
  private queue = Promise.resolve()
  private id(key: K) { return JSON.stringify(key) }
  read(key: K) { return Promise.resolve(this.rows.get(this.id(key)) ?? null) }
  transact<T>(key: K, transition: AtomicRecordBackend<K, R>["transact"] extends (key: K, transition: infer F) => unknown ? F : never): Promise<T> {
    const task = this.queue.then(async () => {
      const id = this.id(key)
      const outcome = await transition(this.rows.get(id) ?? null, new Date(this.now), () => `token-${++this.token}`)
      this.rows.set(id, outcome.record)
      return outcome.result as T
    })
    this.queue = task.then(() => undefined, () => undefined)
    return task
  }
}
const appScope = { kind: "application", applicationKey: "app" } as const
const scopeId = encodeExecutionScopeId(appScope)
const provenance = { format: "framework.authority-provenance", formatVersion: 1 } as never
const key: InboxKey = { consumerKey: "ledger", messageId: "m1", scopeId }
const principal = { id: "op", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-09-17T00:00:00Z" } } as const
/** The replay requester: the identity the grant's plan was authorized for. */
const requester = { format: "framework.authority-provenance", formatVersion: 1, actor: principal, subject: principal } as never
const grantFor = (target: InboxKey) => issueReplayGrant(createAuthorizedExecutionPlan({ identity: { actor: principal, subject: principal }, scope: appScope, action: "replay", operationKind: "mutation", readableFields: new Set(), writableFields: new Set(), obligations: [], dynamicFacts: [], policy: { key: "p", version: 1, digest: "d" } }), target)
const record: InboxRecord = { ...key, consumerDefinitionVersion: 1, state: "pending", attempt: 0, replayGeneration: 0, claim: null, firstObservedAt: "2026-09-11T00:00:00.000Z", lastObservedAt: "2026-09-11T00:00:00.000Z", eventFormatVersion: 1, eventPayloadVersion: 1, originalProvenance: provenance, replay: { kind: "original-delivery" }, history: [] }

describe.each([["PG", createDrizzlePgInboxStore], ["D1", createDrizzleD1InboxStore]] as const)("%s EV1 inbox conformance", (_name, factory) => {
  it("atomically claims, rejects races, renews, and fences stale owners after takeover", async () => {
    const backend = new MemoryBackend<InboxKey, InboxRecord>(); const store = factory(backend); await store.observe(record)
    const [winner, loser] = await Promise.all([store.claim(key, "a", 1000), store.claim(key, "b", 1000)])
    expect([winner, loser].filter(Boolean)).toHaveLength(1)
    const first = winner ?? loser!; const renewed = await store.renew(key, inboxClaimFence(first)!, 2000); expect(renewed.claim!.leaseExpiresAt).toBe("2026-09-11T00:00:02.000Z")
    backend.now = new Date("2026-09-11T00:00:03.000Z"); const takeover = await store.claim(key, "b", 1000); expect(takeover!.claim!.token).not.toBe(first.claim!.token)
    await expect(store.acknowledge(key, inboxClaimFence(first)!, async () => 1)).rejects.toMatchObject({ code: "STALE_CLAIM" })
  })
  it("rolls back failed acknowledgement and supports retry, max-attempt dead letter and authorized replay with history", async () => {
    const backend = new MemoryBackend<InboxKey, InboxRecord>(); const store = factory(backend); await store.observe(record)
    let claim = await store.claim(key, "a", 1000); await expect(store.acknowledge(key, inboxClaimFence(claim!)!, async () => { throw new Error("mutation failed") })).rejects.toThrow("mutation failed")
    expect((await store.get(key))!.state).toBe("claimed")
    await store.scheduleRetry(key, inboxClaimFence(claim!)!, "TEMP", 100, 2); backend.now = new Date("2026-09-11T00:00:00.100Z"); claim = await store.claim(key, "b", 1000)
    const dead = await store.scheduleRetry(key, inboxClaimFence(claim!)!, "MAX", 100, 2); expect(dead.state).toBe("dead_lettered"); expect(dead.history).toHaveLength(1)
    const replayed = await store.replay(key, { requestedBy: requester, reason: "operator approved", grant: grantFor(key), validateReplayEligibility: () => {} }); expect(replayed).toMatchObject({ state: "pending", attempt: 0, replayGeneration: 1 }); expect(replayed.history).toHaveLength(1)
  })
  it("replay accepts only the issued grant for the same key; the removed boolean is refused; neither fails closed", async () => {
    const dead = async () => {
      const store = factory(new MemoryBackend<InboxKey, InboxRecord>()); await store.observe(record)
      const claim = await store.claim(key, "a", 1000); await store.deadLetter(key, inboxClaimFence(claim!)!, "FATAL"); return store
    }
    const grant = grantFor(key); const checked: string[] = []
    const base = { requestedBy: requester, reason: "r", validateReplayEligibility: () => { checked.push("x") } }
    const store = await dead()
    const forged: unknown[] = [{ ...grant }, JSON.parse(JSON.stringify(grant)), Object.create(grant), { kind: grant.kind, key, plan: grant.plan }, Object.freeze({ ...grant }), grantFor({ ...key, messageId: "other" })]
    for (const bad of forged) { expect(() => store.replay(key, { ...base, grant: bad as never })).toThrow(ForbiddenError); expect(() => store.replay(key, { ...base, grant: bad as never, authorized: true } as never)).toThrow(ForbiddenError) }
    // The removed boolean is not honoured: with no grant the request is refused, whatever else it carries.
    expect(() => store.replay(key, base as never)).toThrow(ConfigurationError)
    expect(() => store.replay(key, { ...base, authorized: true } as never)).toThrow(ConfigurationError)
    expect(checked).toEqual([]); expect((await store.get(key))!.state).toBe("dead_lettered")
    expect(await store.replay(key, { ...base, grant })).toMatchObject({ state: "pending", replayGeneration: 1 })
    // The grant authorized that one replay; presenting it again is refused before any storage access.
    expect(() => store.replay(key, { ...base, grant })).toThrow(ForbiddenError)
    expect(await (await dead()).replay(key, { ...base, grant: grantFor(key) })).toMatchObject({ state: "pending", replayGeneration: 1 })
  })
})

it("D1 outbox dispatch is atomically claimed and token fenced", async () => {
  const backend = new MemoryBackend<OutboxDeliveryKey, OutboxDeliveryRecord>(); const store = createDrizzleD1OutboxStore(backend)
  const outbox: OutboxDeliveryRecord = { envelope: { messageId: "m2" } as never, scopeId, idempotencyKey: "k", state: "pending", attempt: 0, claim: null }
  await store.append(outbox); const key = { messageId: "m2", scopeId }; const claim = await store.claim(key, "publisher", 1000); await store.markPublished(key, outboxClaimFence(claim!)!); expect((await store.get(key))!.state).toBe("published")
})
