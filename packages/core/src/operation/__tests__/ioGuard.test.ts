import { describe, expect, expectTypeOf, it, vi } from "vitest"
import { CancelledError, TimeoutError, ConfigurationError } from "../../domain/errors"
import { assertIoActive, createExecutionDeadline, type IoContext } from "../deadline"
import { guardIo, guardStop, mergeIoContext, type IoSlot, type IoSpec } from "../ioGuard"
import { IO_PORT_SPECS } from "../ioPorts"

const NOW = new Date("2030-01-01T00:00:00.000Z")
const clock = { now: () => NOW }
const expired = createExecutionDeadline(new Date(NOW.getTime() - 1))
const exactlyNow = createExecutionDeadline(new Date(NOW.getTime()))
const live = createExecutionDeadline(new Date(NOW.getTime() + 60_000))
const aborted = (): AbortSignal => { const controller = new AbortController(); controller.abort(); return controller.signal }

describe("assertIoActive", () => {
  it("accepts an absent context and an empty one", () => {
    expect(() => assertIoActive(undefined, clock)).not.toThrow()
    expect(() => assertIoActive({}, clock)).not.toThrow()
  })

  it("fails with the pipeline's errors: CancelledError for an abort, TimeoutError for an expired deadline", () => {
    expect(() => assertIoActive({ signal: aborted() }, clock)).toThrow(CancelledError)
    expect(() => assertIoActive({ deadline: expired }, clock)).toThrow(TimeoutError)
    expect(() => assertIoActive({ deadline: exactlyNow }, clock)).toThrow(TimeoutError)
    expect(() => assertIoActive({ signal: new AbortController().signal, deadline: live }, clock)).not.toThrow()
  })

  it("keeps the abort reason when it already is a framework error, and checks the signal before the deadline", () => {
    const controller = new AbortController()
    const reason = new TimeoutError("upstream gave up")
    controller.abort(reason)
    expect(() => assertIoActive({ signal: controller.signal, deadline: live }, clock)).toThrow(reason)
    expect(() => assertIoActive({ signal: aborted(), deadline: expired }, clock)).toThrow(CancelledError)
  })

  it("rejects a clock or deadline that is not a valid date instead of treating it as live", () => {
    expect(() => assertIoActive({ deadline: live }, { now: () => new Date(Number.NaN) })).toThrow(ConfigurationError)
  })
})

describe("mergeIoContext", () => {
  it("returns the other side when one is absent, and undefined when nothing is left", () => {
    const io: IoContext = { deadline: live }
    expect(mergeIoContext(undefined, undefined)).toBeUndefined()
    expect(mergeIoContext(io, undefined)).toBe(io)
    expect(mergeIoContext(undefined, io)).toBe(io)
    expect(mergeIoContext(io, io)).toBe(io)
    expect(mergeIoContext({}, {})).toBeUndefined()
  })

  it("keeps the earlier deadline and aborts when either signal aborts", () => {
    const sooner = createExecutionDeadline(new Date(NOW.getTime() + 1_000))
    expect(mergeIoContext({ deadline: live }, { deadline: sooner })?.deadline).toBe(sooner)
    expect(mergeIoContext({ deadline: sooner }, { deadline: live })?.deadline).toBe(sooner)
    const first = new AbortController()
    const second = new AbortController()
    const merged = mergeIoContext({ signal: first.signal }, { signal: second.signal })!
    expect(merged.signal!.aborted).toBe(false)
    second.abort()
    expect(merged.signal!.aborted).toBe(true)
    expect(mergeIoContext({ signal: first.signal }, { signal: first.signal })?.signal).toBe(first.signal)
    expect(mergeIoContext({ signal: first.signal }, { deadline: sooner })).toEqual({ signal: first.signal, deadline: sooner })
  })
})

type SpyPort = Record<string, ReturnType<typeof vi.fn>>

function spyPort(spec: Readonly<Record<string, IoSlot>>): SpyPort {
  return Object.fromEntries(Object.keys(spec).map((method) => [method, vi.fn(async () => undefined)]))
}

/** Arguments that fill every position before `io`, so the slot's index is observable in the call the adapter sees. */
function argsFor(slot: IoSlot, io?: IoContext): unknown[] {
  if (typeof slot === "number") {
    const args: unknown[] = Array.from({ length: slot }, (_, index) => `arg${index}`)
    if (io !== undefined) args.push(io)
    return args
  }
  return [{ marker: "args", ...(io !== undefined ? { io } : {}) }]
}

const ports = Object.entries(IO_PORT_SPECS) as [string, Readonly<Record<string, IoSlot>>][]
const methods = ports.flatMap(([port, spec]) => Object.entries(spec).map(([method, slot]) => ({ port, method, slot, spec })))

describe("the I/O port inventory", () => {
  it("covers every port the framework adapters implement", () => {
    expect(ports.map(([name]) => name)).toEqual([
      "repository", "atomicBatch", "cache", "rateLimitStore", "idempotency", "outboxSink", "auditSink", "auditRetention", "outboxStore", "eventPublisher",
      "deliveryRetention", "inbox", "lease", "jobStore", "jobRetention", "jobAdmin", "workflowAdmin", "outboxAdmin", "jobAdminBatch", "workflowAdminBatch", "outboxAdminBatch", "jobProgress", "scheduleStore", "scheduleWriteStore", "workflowStore", "workflowChildStore", "workflowSignalRetention", "workflowInstanceRetention", "temporalRetention", "sequenceRetention",
      "sequenceStore", "temporalHistory", "sourceLag",
    ])
    expect(methods.length).toBeGreaterThanOrEqual(90)
  })

  it("pins every slot to the port's signature: io is the parameter after the last declared one", () => {
    expect(IO_PORT_SPECS).toEqual({
      atomicBatch: { executeAtomicBatch: 1, executeSemanticAtomicBatch: 1 },
      repository: { findById: 1, findOneWhere: 1, countUpTo: 2, findMany: 1, insert: 1, bulkInsert: 1, update: 3, updateOneWhere: 3, updateOneWhereReturning: 3, updateManyWhere: 3, delete: 2, deleteWhere: 2, findByIdForUpdate: 1, updateVersionedBatch: 2, deleteVersionedBatch: 2 },
      cache: { get: 1, set: 3, delete: 1, has: 1, clear: 0, addToTag: 2, getTagKeys: 1, deleteTag: 1, getTagGeneration: 1, advanceTagGeneration: 1 },
      rateLimitStore: { increment: 2, consume: 1, incrementAtomically: 2, consumeAtomically: 1 },
      idempotency: { acquire: 1, renew: 1, complete: 1, abandon: 1, claimPendingInvalidations: 1, ackClaimedInvalidation: 1, completeClaimedInvalidation: 1, prune: 1, markCommittedInTransaction: 2 },
      outboxSink: { append: 1, appendMany: 1 },
      auditSink: { write: 1 },
      auditRetention: { prune: 1 },
      outboxStore: { append: 1, get: 1, getMany: 1, claim: 4, markPublished: 2, recordFailure: 5, release: 2, listDue: 1 },
      eventPublisher: { publish: 2 },
      deliveryRetention: { prune: 1, countPrunable: 1 },
      inbox: { observe: 1, get: 1, claim: 4, renew: 3, acknowledge: 3, scheduleRetry: 5, deadLetter: 3, release: 2, replay: 2, listDue: 1 },
      lease: { acquire: 3, renew: 3, release: 2, assertCurrent: 2 },
      jobStore: Object.fromEntries(["enqueue", "getById", "getByCorrelationId", "getLatestPriorScheduleExecution", "getByIdempotencyKey", "claimDue", "start", "renewLease", "markSucceeded", "markRetrying", "markFailed", "release", "cancel", "findPending", "countWithoutAuthority"].map((method) => [method, { field: 0 }])),
      jobRetention: { prune: 1, countPrunable: 1 },
      jobAdmin: { list: { field: 0 }, requeue: { field: 0 } },
      workflowAdmin: { list: 1, reopenCompensation: 2, migrateVersion: 2 },
      outboxAdmin: { list: 1, requeue: 1 },
      jobAdminBatch: { requeue: { field: 0 }, cancel: { field: 0 }, prune: { field: 0 }, countPrunable: { field: 0 } },
      workflowAdminBatch: { reopenCompensation: { field: 0 }, migrateVersion: { field: 0 } },
      outboxAdminBatch: { requeue: { field: 0 }, prune: { field: 0 }, countPrunable: { field: 0 } },
      jobProgress: { read: 1, write: 3 },
      scheduleStore: { claimDueSchedules: { field: 0 }, advanceSchedule: { field: 0 }, releaseSchedule: { field: 0 }, renewScheduleLease: { field: 0 }, clearScheduleQuarantine: 1 },
      scheduleWriteStore: { createSchedule: { field: 0 }, getSchedule: { field: 0 }, disableSchedule: { field: 0 } },
      workflowStore: { start: 1, get: 1, claimDue: 1, countWithoutAuthority: 0, assertLease: 1, renewLease: 2, commit: 2, deliverSignal: 2, cancel: 2, getSignal: 2, getSignalById: 2 },
      workflowChildStore: { commitWithChildren: 3, listUnsettledChildren: 1, markChildSettled: 1, listChildren: 2 },
      workflowSignalRetention: { prune: 1, countPrunable: 1 },
      workflowInstanceRetention: { pruneInstances: 1, countPrunableInstances: 1 },
      temporalRetention: { prune: 1, countPrunable: 1 },
      sequenceRetention: { prune: 1, countPrunable: 1 },
      sequenceStore: { next: 3 },
      temporalHistory: { append: 1, saveSnapshot: 1, latestSnapshot: 2, revisions: 2 },
      sourceLag: { readLag: 0 },
    })
  })

  it("uses the args-field convention only for the job, job admin, admin batch and schedule ports, and the positional one everywhere else", () => {
    const fieldPorts = new Set(methods.filter(({ slot }) => typeof slot !== "number").map(({ port }) => port))
    expect([...fieldPorts].sort()).toEqual(["jobAdmin", "jobAdminBatch", "jobStore", "outboxAdminBatch", "scheduleStore", "scheduleWriteStore", "workflowAdminBatch"])
    for (const port of fieldPorts) {
      const spec = IO_PORT_SPECS[port as keyof typeof IO_PORT_SPECS] as Readonly<Record<string, IoSlot>>
      for (const [method, slot] of Object.entries(spec)) {
        // clearScheduleQuarantine(scheduleId) is the one scalar-argument method of an args-style port.
        if (method !== "clearScheduleQuarantine") expect(slot).toEqual({ field: 0 })
      }
    }
  })
})

describe.each(methods)("$port.$method guarded", ({ method, slot, spec }) => {
  const bound = (io: IoContext | undefined) => {
    const port = spyPort(spec)
    return { port, guarded: guardIo(port as object, spec as never, { clock, ...(io !== undefined ? { io } : {}) }) as Record<string, (...args: unknown[]) => Promise<unknown>> }
  }

  it("fails before the adapter method runs when the bound deadline has passed", async () => {
    const { port, guarded } = bound({ deadline: expired })
    await expect(guarded[method]!(...argsFor(slot))).rejects.toBeInstanceOf(TimeoutError)
    expect(port[method]).not.toHaveBeenCalled()
  })

  it("fails before the adapter method runs when the bound signal is already aborted", async () => {
    const { port, guarded } = bound({ signal: aborted() })
    await expect(guarded[method]!(...argsFor(slot))).rejects.toBeInstanceOf(CancelledError)
    expect(port[method]).not.toHaveBeenCalled()
  })

  it("fails before the adapter method runs when the caller's own io is expired or aborted", async () => {
    const { port, guarded } = bound(undefined)
    await expect(guarded[method]!(...argsFor(slot, { deadline: expired }))).rejects.toBeInstanceOf(TimeoutError)
    await expect(guarded[method]!(...argsFor(slot, { signal: aborted() }))).rejects.toBeInstanceOf(CancelledError)
    expect(port[method]).not.toHaveBeenCalled()
  })

  it("rejects instead of throwing synchronously", () => {
    const { guarded } = bound({ deadline: expired })
    let returned: Promise<unknown> | undefined
    expect(() => { returned = guarded[method]!(...argsFor(slot)) }).not.toThrow()
    expect(returned).toBeInstanceOf(Promise)
    return returned!.catch(() => undefined)
  })

  it("hands the adapter the bound io at the declared slot and leaves every other argument where it was", async () => {
    const io: IoContext = { signal: new AbortController().signal, deadline: live }
    const { port, guarded } = bound(io)
    await guarded[method]!(...argsFor(slot))
    expect(port[method]).toHaveBeenCalledTimes(1)
    const call = port[method]!.mock.calls[0]!
    if (typeof slot === "number") {
      expect(call).toHaveLength(slot + 1)
      expect(call.slice(0, slot)).toEqual(argsFor(slot))
      expect(call[slot]).toEqual(io)
    } else {
      expect(call).toHaveLength(1)
      expect(call[0]).toMatchObject({ marker: "args", io })
    }
  })

  it("merges the caller's io with the bound one: the earlier deadline wins", async () => {
    const sooner = createExecutionDeadline(new Date(NOW.getTime() + 1_000))
    const { port, guarded } = bound({ deadline: live })
    await guarded[method]!(...argsFor(slot, { deadline: sooner }))
    const call = port[method]!.mock.calls[0]!
    const seen = (typeof slot === "number" ? call[slot] : (call[0] as { io: IoContext }).io) as IoContext
    expect(seen.deadline).toBe(sooner)
  })

  it("adds nothing when there is no io anywhere, so an adapter sees exactly the caller's arguments", async () => {
    const { port, guarded } = bound(undefined)
    const args = argsFor(slot)
    await guarded[method]!(...args)
    expect(port[method]).toHaveBeenCalledWith(...args)
    expect(port[method]!.mock.calls[0]).toHaveLength(args.length)
  })
})

describe("guardIo mechanics", () => {
  const spec = Object.freeze({ read: 1 }) satisfies IoSpec<{ read(id: string, io?: IoContext): Promise<string>; name: string; plain(): number }>

  it("passes properties and unspec'd methods through, calls adapter methods on the adapter, and keeps method identity stable", async () => {
    class Adapter {
      readonly name = "adapter"
      #secret = "private"
      async read(id: string, io?: IoContext): Promise<string> { return `${id}:${this.#secret}:${io === undefined ? "no-io" : "io"}` }
      plain(): number { return this.#secret.length }
    }
    const guarded = guardIo(new Adapter(), spec as never, { clock, io: { deadline: live } })
    expect(guarded.name).toBe("adapter")
    expect(guarded.plain()).toBe(7)
    await expect(guarded.read("a")).resolves.toBe("a:private:io")
    expect(guarded.read).toBe(guarded.read)
  })

  it("works over a frozen adapter, which a plain Proxy could not wrap", async () => {
    const frozen = Object.freeze({ read: async (id: string) => id, flag: true })
    const guarded = guardIo(frozen, { read: 1 }, { clock, io: { deadline: expired } })
    await expect(guarded.read("x")).rejects.toBeInstanceOf(TimeoutError)
    expect(guarded.flag).toBe(true)
    expect(Object.keys(guarded)).toEqual(["read", "flag"])
    expect("read" in guarded).toBe(true)
    expect(Object.getPrototypeOf(guarded)).toBe(Object.prototype)
    expect(Object.getOwnPropertyDescriptor(guarded, "flag")?.value).toBe(true)
    expect(Object.getOwnPropertyDescriptor(guarded, "read")?.value).toBe(guarded.read)
    expect(Object.getOwnPropertyDescriptor(guarded, "missing")).toBeUndefined()
  })

  it("exposes accessor properties through the view and refuses redefinition or deletion", () => {
    const target = { get value() { return 42 }, read: async () => 1 }
    const guarded = guardIo(target, { read: 0 }, { clock })
    expect(guarded.value).toBe(42)
    expect(Object.getOwnPropertyDescriptor(guarded, "value")?.get?.()).toBe(42)
    expect(() => Object.defineProperty(guarded, "value", { value: 1 })).toThrow()
    expect(Reflect.deleteProperty(guarded, "value")).toBe(false)
  })

  it("forwards writes to the adapter", () => {
    const target: { level: number; read(): Promise<number> } = { level: 1, read: async () => 1 }
    const guarded = guardIo(target, { read: 0 }, { clock })
    guarded.level = 2
    expect(target.level).toBe(2)
  })

  it("leaves a non-object arguments value to the adapter's own validation", async () => {
    const read = vi.fn(async (_args: unknown) => "ok")
    const guarded = guardIo({ read }, { read: { field: 0 } }, { clock, io: { deadline: live } })
    await guarded.read(undefined)
    expect(read).toHaveBeenCalledWith(undefined)
  })

  it("does not mutate the caller's arguments object when it adds io", async () => {
    const read = vi.fn(async (_args: { id: string; io?: IoContext }) => "ok")
    const guarded = guardIo({ read }, { read: { field: 0 } }, { clock, io: { deadline: live } })
    const args = { id: "1" }
    await guarded.read(args)
    expect(args).toEqual({ id: "1" })
    expect(read.mock.calls[0]![0].io).toEqual({ deadline: live })
  })

  it("is exact in its types: a port method without a slot does not compile", () => {
    interface Port { read(id: string, io?: IoContext): Promise<string>; write?(id: string): Promise<void>; readonly label: string; sync(): void }
    expectTypeOf<IoSpec<Port>>().toEqualTypeOf<{ readonly read: IoSlot; readonly write?: IoSlot }>()
    // @ts-expect-error `write` is optional but `read` is not
    const missing: IoSpec<Port> = {}
    void missing
  })
})

describe("guardStop", () => {
  it("returns the port itself without a signal, and gates its calls once the signal fires", async () => {
    const claim = vi.fn(async (_key: string, _io?: IoContext) => "claimed")
    const port = { claim }
    expect(guardStop(port, { claim: 1 }, undefined)).toBe(port)
    const controller = new AbortController()
    const gated = guardStop(port, { claim: 1 }, controller.signal)
    await expect(gated.claim("k")).resolves.toBe("claimed")
    controller.abort()
    await expect(gated.claim("k")).rejects.toBeInstanceOf(CancelledError)
    expect(claim).toHaveBeenCalledTimes(1)
  })
})

describe("guard edge cases", () => {
  it("returns the first of two equal deadlines and keeps a lone signal or deadline on the merged context", () => {
    const a = createExecutionDeadline(new Date(NOW.getTime() + 5))
    const b = createExecutionDeadline(new Date(NOW.getTime() + 5))
    expect(mergeIoContext({ deadline: a }, { deadline: b })?.deadline).toBe(a)
    const controller = new AbortController()
    expect(mergeIoContext({ signal: controller.signal }, { deadline: a })).toEqual({ signal: controller.signal, deadline: a })
    expect(mergeIoContext({ deadline: a }, { signal: controller.signal })).toEqual({ signal: controller.signal, deadline: a })
    expect(Object.keys(mergeIoContext({ deadline: a }, { deadline: b })!)).toEqual(["deadline"])
    expect(Object.keys(mergeIoContext({ signal: controller.signal }, { signal: controller.signal })!)).toEqual(["signal"])
  })

  it("does not read or write an io on a null arguments value, and pads a missing positional parameter with undefined", async () => {
    const read = vi.fn(async (..._args: unknown[]) => "ok")
    const guarded = guardIo({ read }, { read: { field: 0 } }, { clock, io: { deadline: live } })
    await guarded.read(null)
    expect(read).toHaveBeenCalledWith(null)
    const positional = guardIo({ read }, { read: 3 }, { clock, io: { deadline: live } })
    await positional.read("a")
    expect(read).toHaveBeenLastCalledWith("a", undefined, undefined, { deadline: live })
    await positional.read("a", "b", "c", "d-extra")
    expect(read.mock.calls.at(-1)).toEqual(["a", "b", "c", { deadline: live }])
    const nullArgs = guardIo({ read }, { read: { field: 0 } }, { clock })
    await expect(nullArgs.read(null)).resolves.toBe("ok")
  })

  it("keeps the enumerable flag of a property through the view", () => {
    const target = Object.defineProperty({}, "hidden", { value: 1, enumerable: false, configurable: true })
    const guarded = guardIo(Object.assign(target, { read: async () => 1, shown: 2 }), { read: 0 }, { clock })
    expect(Object.getOwnPropertyDescriptor(guarded, "hidden")?.enumerable).toBe(false)
    expect(Object.getOwnPropertyDescriptor(guarded, "shown")?.enumerable).toBe(true)
    const accessor = Object.defineProperty({ read: async () => 1 }, "lazy", { get: () => 7, enumerable: true, configurable: true })
    expect(Object.getOwnPropertyDescriptor(guardIo(accessor, { read: 0 }, { clock }), "lazy")?.enumerable).toBe(true)
  })

  it("names the invalid deadline and clock, and rejects a deadline that is not a valid Date", () => {
    expect(() => createExecutionDeadline("2030-01-01" as never)).toThrow("Execution deadline must be a valid Date")
    expect(() => createExecutionDeadline(new Date(Number.NaN))).toThrow("Execution deadline must be a valid Date")
    expect(() => assertIoActive({ deadline: live }, { now: () => new Date(Number.NaN) })).toThrow("Execution clock and deadline must be valid dates")
  })
})
