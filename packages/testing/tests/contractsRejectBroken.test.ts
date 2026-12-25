import { describe, expect, it, vi } from "vitest"
import type { CacheAdapter } from "@xonava/core/cache"
import type { AuditSink, IdempotencyPort, OutboxRecord, OutboxSink } from "@xonava/core/events"
import type { JobStore, ScheduleStore } from "@xonava/core/execution"
import { createInMemoryLiveBus, type LiveBus } from "@xonava/core/live"
import type { AtomicBatchProvider, PersistenceProvider, SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import type { SecretProvider } from "@xonava/core/secrets"
import type { WorkflowStore } from "@xonava/core/workflow"
import { InMemoryCacheAdapter } from "@xonava/adapters/cache"
import {
  SEMANTIC_BATCH_CONTRACT_ENTITY,
  SEMANTIC_BATCH_TYPED_ENTITY,
  createInMemorySemanticBatchProvider,
  jobFencingSubject,
  leaseFencingSubject,
  runAtomicRollbackContractTests,
  runAuditGuaranteeContractTests,
  runCacheAdapterContractTests,
  runCacheGenerationItemContractTests,
  runFencingContractTests,
  runIdempotencyTransitionContractTests,
  runIoDeadlineContractTests,
  runJobStoreConcurrencyContractTests,
  runJobStoreReserveStartContractTests,
  runOutboxConcurrencyContractTests,
  runOutboxReplayContractTests,
  runPersistenceProviderContractTests,
  runScheduleConcurrencyContractTests,
  runLiveBusContractTests,
  runSecretProviderConformanceTests,
  runSemanticAtomicBatchContractTests,
  runSemanticAtomicBatchTypedTests,
  scheduleFencingSubject,
  workflowFencingSubject,
} from "../src/index"
import { failingCases } from "./captureContract"
import { createReservingMemoryJobStore } from "./memoryJobStores"
import { createMemoryMultiScheduleStore } from "./memorySchedules"

vi.mock("vitest", async (load) => (await import("./captureContract")).mockVitest(await load()))

// The same contracts for tenant and platform requesters, and for a semantic provider that carries fewer value kinds.
for (const requester of [{ scope: "tenant", tenantId: "t1" }, { scope: "platform" }] as const) {
  runJobStoreReserveStartContractTests(`memory, ${requester.scope}`, { createStore: createReservingMemoryJobStore, requester: requester as never, now: new Date("2026-09-01T00:00:00.000Z") })
  runJobStoreConcurrencyContractTests(`memory, ${requester.scope}`, { createStore: createReservingMemoryJobStore, requester: requester as never, now: new Date("2026-09-01T00:00:00.000Z") })
}

type Harness = ReturnType<typeof semanticHarness>
function semanticHarness(entityName: string, wrap: (provider: ReturnType<typeof createInMemorySemanticBatchProvider>) => SemanticAtomicBatchProvider = (provider) => provider) {
  const memory = createInMemorySemanticBatchProvider()
  return {
    provider: wrap(memory),
    seed: async (rows: readonly Record<string, unknown>[]) => { memory.seed(entityName, rows) },
    // Nullable columns an insert omitted read back as null, as from a database.
    readRows: async () => memory.rows(entityName).map((row) => entityName === SEMANTIC_BATCH_TYPED_ENTITY.name ? { big: null, blob: null, ...row } : row).sort((a, b) => String(a.id).localeCompare(String(b.id))),
  }
}

runSemanticAtomicBatchContractTests("memory without cache generations or audit reads", { cacheGeneration: false, createHarness: (): Harness => semanticHarness(SEMANTIC_BATCH_CONTRACT_ENTITY.name) })
runSemanticAtomicBatchTypedTests("memory without bigint, bytes, cache generations or audit reads", { cacheGeneration: false, supports: { bigint: false, bytes: false }, createHarness: (): Harness => semanticHarness(SEMANTIC_BATCH_TYPED_ENTITY.name) })

/** Broken: commits command by command, so an earlier command survives a later failure. */
const nonAtomic = (memory: SemanticAtomicBatchProvider): SemanticAtomicBatchProvider => ({
  ...memory,
  capabilities: memory.capabilities,
  executeSemanticAtomicBatch: async (commands) => {
    const results = []
    for (const command of commands) results.push(...await memory.executeSemanticAtomicBatch([command]))
    return results
  },
})

const record: OutboxRecord = { id: "o1", type: "t", occurredAt: new Date(0), tenantId: null, deduplicationKey: "d1", payload: { n: 1 } } as unknown as OutboxRecord
const acceptingSink = (): OutboxSink => ({ append: async () => {} }) as unknown as OutboxSink

describe("shipped contracts fail a broken implementation", () => {
  it("semantic atomic batch: a provider that is not all-or-nothing", async () => {
    const plain = await failingCases(() => runSemanticAtomicBatchContractTests("broken", { createHarness: () => semanticHarness(SEMANTIC_BATCH_CONTRACT_ENTITY.name, nonAtomic) }))
    expect(plain.failed).toContain("fails the whole batch when an expectedVersion does not match, and rolls the earlier commands back")
    expect(plain.failed).toContain("fails the whole batch on a duplicate primary key")
    const typed = await failingCases(() => runSemanticAtomicBatchTypedTests("broken", { createHarness: () => semanticHarness(SEMANTIC_BATCH_TYPED_ENTITY.name, nonAtomic) }))
    expect(typed.failed).toContain("rolls back a mixed batch when the last command is a delete that misses")
  })

  it("job and schedule concurrency: a store that accepts a stale fence", async () => {
    const jobs = await failingCases(() => runJobStoreConcurrencyContractTests("broken", { createStore: (): JobStore => ({ ...createReservingMemoryJobStore(), renewLease: async () => true }) }))
    expect(jobs.failed).toEqual(["fences stale claims from renewal and completion"])
    const schedules = (broken: Partial<ScheduleStore>) => failingCases(() => runScheduleConcurrencyContractTests("broken", { createStore: () => { const store = createMemoryMultiScheduleStore(); store.seed("s1"); return { ...store, ...broken } } }))
    expect((await schedules({})).failed).toEqual([])
    expect((await schedules({ renewScheduleLease: async () => true })).failed).toEqual(["fences stale claim tokens from renewal and mutation"])
    expect((await schedules({ renewScheduleLease: undefined } as unknown as Partial<ScheduleStore>)).failed).toHaveLength(1)
  })

  it("job reserve/start: a store that counts the attempt at the claim", async () => {
    const { failed } = await failingCases(() => runJobStoreReserveStartContractTests("broken", {
      createStore: () => {
        const store = createReservingMemoryJobStore()
        return { ...store, claimDue: async (args) => (await store.claimDue(args)).map((job) => ({ ...job, currentAttempt: job.currentAttempt + 1, reserved: false })) }
      },
    }))
    expect(failed).toContain("a claim only reserves: no attempt is counted until start, which keeps the token and stamps startedAt")
  })

  it("outbox concurrency and replay: a sink that accepts a conflicting replay", async () => {
    const options = { createSink: acceptingSink, record, conflictingRecord: { ...record, payload: { n: 2 } } }
    expect((await failingCases(() => runOutboxConcurrencyContractTests("broken", options))).failed).toHaveLength(1)
    expect((await failingCases(() => runOutboxReplayContractTests("broken", options))).failed).toHaveLength(1)
  })

  it("idempotency, audit, cache generation and rollback: stores that silently do nothing", async () => {
    const idempotency = await failingCases(() => runIdempotencyTransitionContractTests("broken", {
      createStore: () => ({ acquire: async () => ({ outcome: "acquired", token: "t" }), complete: async () => {}, renew: async () => {} }) as unknown as IdempotencyPort<unknown>,
    }))
    expect(idempotency.failed).toHaveLength(idempotency.total)
    const audit = await failingCases(() => runAuditGuaranteeContractTests("broken", { createSink: () => ({ write: async () => {} }) as AuditSink, record: { id: "a1" } as never, readById: async () => null }))
    expect(audit.failed).toHaveLength(1)
    const silent = () => ({ executeAtomicBatch: async () => [] }) as unknown as AtomicBatchProvider<unknown>
    const generation = await failingCases(() => runCacheGenerationItemContractTests("broken", { createProvider: silent, createPlan: () => ({ items: [{ kind: "cache-generation", tag: "t" }] }) as never, readGeneration: async () => null }))
    expect(generation.failed).toHaveLength(1)
    const rollback = await failingCases(() => runAtomicRollbackContractTests("broken", { createProvider: silent, createPlan: () => ({ items: [] }), assertRolledBack: () => {} }))
    expect(rollback.failed).toHaveLength(1)
  })

  it("persistence provider: a tenant provider that does not scope", async () => {
    const rows = new Map<string, Record<string, unknown>>()
    const provider = () => ({
      capabilities: {},
      repository: () => ({
        insert: async (row: Record<string, unknown>) => { rows.set(row.id as string, row); return row },
        findById: async (id: string) => rows.get(id) ?? null,
        update: async (id: string) => rows.get(id),
      }),
    }) as unknown as PersistenceProvider
    const { failed } = await failingCases(() => runPersistenceProviderContractTests("broken", { createProvider: provider, createTenantProvider: (unscoped) => unscoped }))
    expect(failed).toContain("fences cross-tenant reads and one stale writer across real provider instances")
  })

  it("cache adapter: tag deletion that keeps the values", async () => {
    const { failed } = await failingCases(() => runCacheAdapterContractTests("broken", {
      createAdapter: () => { const cache = new InMemoryCacheAdapter(); return Object.assign(cache, { deleteTag: async () => {} }) as CacheAdapter },
    }))
    expect(failed).toEqual(["invalidates every value associated with a tag"])
  })

  it("secret provider: one that answers every request with the value", async () => {
    const provider = { resolve: async () => ({ value: "wf-1" }) } as unknown as SecretProvider
    const { failed } = await failingCases(() => runSecretProviderConformanceTests("broken", () => ({ provider, text: { key: "k", value: "wf-1" }, missingKey: "absent" })))
    expect(failed).toEqual(expect.arrayContaining(["does not show the value when the result is serialized or inspected", "reports a missing secret as not found", "starts no work for a cancelled or expired request"]))
  })

  it("live bus: one that checks nothing, and one that keeps a stopped listener", async () => {
    type Listener = Parameters<LiveBus["subscribe"]>[0]
    const unchecked = () => {
      const listeners = new Set<Listener>()
      const bus: LiveBus = { publish: async (scopeId, messages) => { for (const listener of listeners) listener(scopeId, messages) }, subscribe: async (listener) => { listeners.add(listener); return async () => { listeners.delete(listener) } } }
      return { first: bus, second: bus }
    }
    expect((await failingCases(() => runLiveBusContractTests("broken", unchecked))).failed).toEqual(expect.arrayContaining([
      "refuses a message that is malformed, carries data or uses a reserved kind, and sends none of its batch", "carries a revocation of the framework to every process, and never a copy of one",
      "keeps a listener that throws from the publisher and from the other listeners", "does not send for a caller that has given up",
    ]))
    const leaking = () => {
      const inner = createInMemoryLiveBus()
      const bus: LiveBus = { publish: inner.publish.bind(inner), subscribe: async (listener) => { await inner.subscribe(listener); return async () => undefined } }
      return { first: bus, second: bus }
    }
    expect((await failingCases(() => runLiveBusContractTests("broken", leaking))).failed).toEqual(["delivers nothing to a listener that has stopped, and stopping twice is harmless"])
  })

  it("I/O deadline: stores whose answers differ from an empty database", async () => {
    const answering = async () => ({})
    const { failed } = await failingCases(() => runIoDeadlineContractTests("broken", {
      jobStore: { getById: answering } as unknown as JobStore,
      scheduleStore: { claimDueSchedules: answering } as unknown as ScheduleStore,
      workflowStore: { get: answering } as unknown as WorkflowStore,
    }))
    expect(failed.filter((name) => name.includes("a live io"))).toHaveLength(3)
    expect((await failingCases(() => runIoDeadlineContractTests("no stores", {}))).total).toBe(0)
  })

  it("fencing: stores that accept any fence, and stores that hand out no claim", async () => {
    const reset = async () => {}
    const jobs = createReservingMemoryJobStore()
    const anyFence = jobFencingSubject({ store: { ...jobs, renewLease: async () => true }, reset: async () => { jobs.reset() }, expireLease: async () => { jobs.advance(7_200_000) } })
    const accepting = await failingCases(() => runFencingContractTests("broken", [anyFence]))
    expect(accepting.failed).toEqual(expect.arrayContaining(["never lets a token from one resource fence another resource", "never accepts a fence presented as another component kind"]))

    const nothing = { claimDue: async () => [], enqueue: async () => ({ id: "j1" }), start: async () => ({}), claimDueSchedules: async () => [] }
    const requester = { scope: "system" as const }
    await expect(jobFencingSubject({ store: nothing as never, reset, expireLease: reset, requester }).grant("a", "o")).rejects.toThrow("did not hand out a fenced claim")
    await expect(workflowFencingSubject({ store: nothing as never, reset, expireLease: reset }).grant("a", "o")).rejects.toThrow("did not hand out a fenced claim")
    await expect(scheduleFencingSubject({ store: nothing as never, reset, expireLease: reset, seed: reset }).grant("a", "o")).rejects.toThrow("did not hand out a fenced claim")
    const held = leaseFencingSubject({ leases: { acquire: async () => null } as never, reset, expire: reset, resource: () => ({}) as never })
    await expect(held.grant("a", "o")).rejects.toThrow("still held")
  })
})
