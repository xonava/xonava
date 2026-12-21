import { describe, expect, it, vi } from "vitest"
import { CancelledError, TimeoutError } from "../../domain/errors"
import { defineConsumer } from "../../events/consumerDefinition"
import { consumeInboxMessage, deliverOutboxMessage } from "../../events/durability/deliveryRunner"
import type { InboxPort } from "../../events/durability/inbox"
import type { OutboxStore } from "../../events/durability/outboxStore"
import type { EventEnvelope } from "../../events/eventEnvelope"
import { checkRateLimit, type AtomicRateLimitStore } from "../../rate-limit/rateLimit"
import { allocateSequence } from "../../sequence/sequence"
import { reconstructAsOf } from "../../temporal/temporal"
import type { TemporalHistoryStore } from "../../temporal/types"
import { createWorkflowRegistry } from "../../workflow/workflowRegistry"
import { dispatchWorkflows } from "../../workflow/workflowDispatcher"
import type { WorkflowStore } from "../../workflow/store"
import { createExecutionDeadline } from "../deadline"

const T0 = new Date("2030-01-01T00:00:00.000Z")
const clock = { now: () => T0 }
const expired = { deadline: createExecutionDeadline(new Date(T0.getTime() - 1)) }
const aborted = (): AbortSignal => { const controller = new AbortController(); controller.abort(); return controller.signal }
const calls = (...ports: object[]): unknown[] => ports.flatMap((port) => Object.values(port).filter((value): value is ReturnType<typeof vi.fn> => typeof value === "function" && "mock" in value))

describe("rate limit io", () => {
  const store = (): AtomicRateLimitStore => ({ increment: vi.fn(async () => ({ count: 1, resetAt: 5 })), incrementAtomically: vi.fn(async () => ({ count: 1, resetAt: 5 })), consumeAtomically: vi.fn(async () => ({ count: 1, resetAt: 5 })) })

  it("fails an expired or aborted check before the store is touched", async () => {
    const limiter = store()
    await expect(checkRateLimit({ store: limiter, key: "k", limit: 3, windowMs: 1000, nowMs: () => T0.getTime(), io: expired })).rejects.toBeInstanceOf(TimeoutError)
    await expect(checkRateLimit({ store: limiter, key: "k", limit: 3, windowMs: 1000, io: { signal: aborted() } })).rejects.toBeInstanceOf(CancelledError)
    for (const spy of calls(limiter)) expect(spy).not.toHaveBeenCalled()
  })

  it("never waves a cancelled caller through, even when the limiter fails open", async () => {
    const limiter = store()
    await expect(checkRateLimit({ store: limiter, key: "k", limit: 3, windowMs: 1000, consistency: "best-effort", failureMode: "fail-open", io: { signal: aborted() } })).rejects.toBeInstanceOf(CancelledError)
    expect(limiter.increment).not.toHaveBeenCalled()
  })

  it("hands a live io to the store's consume and increment calls", async () => {
    const io = { signal: new AbortController().signal }
    const atomic = store()
    await checkRateLimit({ store: atomic, key: "k", limit: 3, windowMs: 1000, io })
    expect(atomic.consumeAtomically).toHaveBeenCalledWith(expect.objectContaining({ key: "k" }), io)
    const { consumeAtomically: _drop, ...withoutConsume } = atomic
    await checkRateLimit({ store: withoutConsume, key: "k", limit: 3, windowMs: 1000, io })
    expect(withoutConsume.incrementAtomically).toHaveBeenCalledWith("k", 1000, io)
    const best = { increment: vi.fn(async () => ({ count: 1, resetAt: 5 })) }
    await checkRateLimit({ store: best, key: "k", limit: 3, windowMs: 1000, consistency: "best-effort", io })
    expect(best.increment).toHaveBeenCalledWith("k", 1000, io)
    await checkRateLimit({ store: best, key: "k", limit: 3, windowMs: 1000, consistency: "best-effort" })
    expect(best.increment).toHaveBeenLastCalledWith("k", 1000)
  })
})

describe("sequence io", () => {
  const request = { scopeId: "tenant-a" as never, definition: { name: "invoice", padding: 3 } }
  it("fails an expired allocation before the store is touched and forwards a live io", async () => {
    const next = vi.fn(async () => 7)
    await expect(allocateSequence({ next }, { ...request, io: expired }, clock.now)).rejects.toBeInstanceOf(TimeoutError)
    expect(next).not.toHaveBeenCalled()
    const io = { signal: new AbortController().signal }
    await expect(allocateSequence({ next }, { ...request, io }, clock.now)).resolves.toMatchObject({ value: 7 })
    expect(next).toHaveBeenCalledWith("tenant-a", "invoice", "all", io)
    await allocateSequence({ next }, request, clock.now)
    expect(next).toHaveBeenLastCalledWith("tenant-a", "invoice", "all")
  })
})

describe("temporal io", () => {
  const resource = { scopeId: "tenant-a" as never, entityType: "doc", entityId: "1" }
  const store = (): TemporalHistoryStore => ({ append: vi.fn(), saveSnapshot: vi.fn(), latestSnapshot: vi.fn(async () => null), revisions: vi.fn(async () => ({ items: [], hasMore: false })) })

  it("fails an expired reconstruction before any read and forwards a live io to every read", async () => {
    const history = store()
    await expect(reconstructAsOf(history, resource, T0, { io: expired, clock })).rejects.toBeInstanceOf(TimeoutError)
    await expect(reconstructAsOf(history, resource, T0, { io: { signal: aborted() } })).rejects.toBeInstanceOf(CancelledError)
    expect(history.latestSnapshot).not.toHaveBeenCalled()
    expect(history.revisions).not.toHaveBeenCalled()
    const io = { signal: new AbortController().signal }
    await reconstructAsOf(history, resource, T0, { io })
    expect(history.latestSnapshot).toHaveBeenCalledWith(resource, T0, io)
    expect(history.revisions).toHaveBeenCalledWith(resource, expect.objectContaining({ afterRevision: 0 }), io)
  })

  it("stops between pages when the signal fires, without another read", async () => {
    const controller = new AbortController()
    const history = store()
    const revision = (n: number) => ({ scopeId: resource.scopeId, entityType: "doc", entityId: "1", revision: n, kind: n === 1 ? "created" : "updated", occurredAt: new Date(2026, 0, n), state: { n } })
    ;(history.revisions as ReturnType<typeof vi.fn>).mockImplementation(async (_resource, options: { afterRevision: number }) => {
      if (options.afterRevision === 0) { controller.abort(); return { items: [revision(1)], hasMore: true } }
      return { items: [revision(2)], hasMore: false }
    })
    await expect(reconstructAsOf(history, resource, new Date(2027, 0, 1), { io: { signal: controller.signal }, pageSize: 1 })).rejects.toBeInstanceOf(CancelledError)
    expect(history.revisions).toHaveBeenCalledTimes(1)
  })
})

describe("workflow dispatcher stop signal", () => {
  const spyStore = () => ({
    start: vi.fn(), get: vi.fn(), claimDue: vi.fn(async () => []), countWithoutAuthority: vi.fn(async () => 0), assertLease: vi.fn(), renewLease: vi.fn(), commit: vi.fn(), deliverSignal: vi.fn(), cancel: vi.fn(),
  })
  const options = (store: object, signal?: AbortSignal) => ({ store: store as WorkflowStore, registry: createWorkflowRegistry(), workerId: "w", claimLimit: 5, leaseDurationMs: 600, ...(signal !== undefined ? { signal } : {}) })

  it("makes no store call when the stop signal is already aborted", async () => {
    const store = spyStore()
    await expect(dispatchWorkflows(options(store, aborted()))).resolves.toMatchObject({ claimed: 0 })
    for (const spy of calls(store)) expect(spy).not.toHaveBeenCalled()
  })

  it("passes the stop signal to the claim and the authority count, and nothing without one", async () => {
    const controller = new AbortController()
    const store = spyStore()
    await dispatchWorkflows(options(store, controller.signal))
    expect(store.claimDue).toHaveBeenCalledWith(expect.objectContaining({ requireAuthority: true }), { signal: controller.signal })
    expect(store.countWithoutAuthority).toHaveBeenCalledWith({ signal: controller.signal })
    const plain = spyStore()
    await dispatchWorkflows(options(plain))
    expect(plain.claimDue.mock.calls[0]).toHaveLength(1)
    expect(plain.countWithoutAuthority.mock.calls[0]).toHaveLength(0)
  })

  it("counts instances without authority at the first tick and then once per authorityGapCheckIntervalMs", async () => {
    let at = new Date("2030-01-01T00:00:00.000Z")
    const store = spyStore()
    const clock = { now: () => at, sleep: async () => undefined, setTimeout: () => 0, clearTimeout: () => undefined }
    const run = (extra: object) => dispatchWorkflows({ ...options(store), clock, authorityGapCheckIntervalMs: 60_000, ...extra } as never)
    await run({}); await run({})
    expect(store.countWithoutAuthority).toHaveBeenCalledTimes(1)
    at = new Date(at.getTime() + 60_000)
    await run({})
    expect(store.countWithoutAuthority).toHaveBeenCalledTimes(2)
    await run({ authorityGapCheckIntervalMs: 0 }); await run({ authorityGapCheckIntervalMs: 0 })
    expect(store.countWithoutAuthority).toHaveBeenCalledTimes(4)
    await expect(run({ authorityGapCheckIntervalMs: -1 })).rejects.toThrow(/authorityGapCheckIntervalMs/)
  })
})

describe("delivery runners stop signal", () => {
  const envelope = { format: "framework.event", formatVersion: 1, messageId: "m1", eventType: "order.placed", payloadVersion: 1, occurredAt: T0.toISOString(), scopeId: "fscope:v1:test", payload: {} } as unknown as EventEnvelope
  const key = { messageId: "m1", scopeId: "fscope:v1:test" as never }
  const outboxStore = (): OutboxStore => ({ append: vi.fn(), get: vi.fn(), claim: vi.fn(async () => null), markPublished: vi.fn(), recordFailure: vi.fn() })
  const inboxPort = (): InboxPort => ({
    observe: vi.fn(async (record) => ({ ...record, state: "pending" as const })), get: vi.fn(), claim: vi.fn(async () => null), renew: vi.fn(), acknowledge: vi.fn(), scheduleRetry: vi.fn(), deadLetter: vi.fn(), replay: vi.fn(),
  })
  const consumer = defineConsumer({ key: "ledger", definitionVersion: 1, eventType: "order.placed", acceptedPayloadVersions: [1], authority: "event-provenance", retry: { maxAttempts: 2, delayMs: () => 100 }, transaction: { mode: "required" } })

  it("makes no store call when the signal is already aborted", async () => {
    const store = outboxStore()
    await expect(deliverOutboxMessage({ store, publisher: { publish: vi.fn() }, key, owner: "r", leaseMs: 1000, signal: aborted() })).resolves.toMatchObject({ outcome: "cancelled" })
    const inbox = inboxPort()
    await expect(consumeInboxMessage({ inbox, envelope, consumer, owner: "w", leaseMs: 1000, handle: vi.fn(), signal: aborted() })).resolves.toMatchObject({ outcome: "cancelled" })
    for (const spy of calls(store, inbox)) expect(spy).not.toHaveBeenCalled()
  })

  it("hands the signal to the claim and the observation, which are the calls that take new work", async () => {
    const controller = new AbortController()
    const store = outboxStore()
    await deliverOutboxMessage({ store, publisher: { publish: vi.fn() }, key, owner: "r", leaseMs: 1000, signal: controller.signal })
    expect(store.claim).toHaveBeenCalledWith(key, "r", 1000, expect.any(Number), { signal: controller.signal })
    const inbox = inboxPort()
    await consumeInboxMessage({ inbox, envelope, consumer, owner: "w", leaseMs: 1000, handle: vi.fn(), now: () => T0, signal: controller.signal })
    expect(inbox.observe).toHaveBeenCalledWith(expect.objectContaining({ messageId: "m1" }), { signal: controller.signal })
    expect(inbox.claim).toHaveBeenCalledWith(expect.anything(), "w", 1000, expect.any(Number), { signal: controller.signal })
  })
})
