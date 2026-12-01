import { describe, expect, it } from "vitest"
import { CancelledError, TimeoutError } from "@xonava/core/domain"
import type { JobRequester, JobStore } from "@xonava/core/execution"
import type { ScheduleStore } from "@xonava/core/execution"
import { createExecutionDeadline, guardIo, IO_PORT_SPECS, type IoContext, type IoSlot } from "@xonava/core/operation"
import type { WorkflowStore } from "@xonava/core/workflow"

export interface IoDeadlineContractOptions {
  /** The adapter's job store, on a database that has its schema and holds no job called `io-contract-missing`. */
  readonly jobStore?: JobStore
  readonly scheduleStore?: ScheduleStore
  readonly workflowStore?: WorkflowStore
  readonly requester?: JobRequester
}

type Calls = { readonly method: string; readonly args: readonly unknown[] }[]

/** A view of `store` that records every call that reaches it, so a test can prove the guard stopped one before the adapter. */
function observe<T extends object>(store: T): { readonly observed: T; readonly calls: Calls } {
  const calls: { method: string; args: unknown[] }[] = []
  const observed = new Proxy(store, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target)
      if (typeof value !== "function") return value
      return (...args: unknown[]): unknown => { calls.push({ method: String(property), args }); return Reflect.apply(value, target, args) }
    },
  })
  return { observed, calls }
}

const wallClock = { now: (): Date => new Date() }
const expired = (): IoContext => ({ deadline: createExecutionDeadline(new Date(Date.now() - 1_000)) })
const aborted = (): IoContext => { const controller = new AbortController(); controller.abort(); return { signal: controller.signal } }
const live = (): IoContext => ({ signal: new AbortController().signal, deadline: createExecutionDeadline(new Date(Date.now() + 60_000)) })

/** Arguments that reach the declared slot; the guard rejects before the adapter reads any of them. */
function placeholderArgs(slot: IoSlot): unknown[] {
  return typeof slot === "number" ? Array.from({ length: slot }, () => undefined) : [{}]
}

/**
 * The pre-I/O contract of the I/O ports (docs/spec/operations.md, "Deadlines and cancellation on every port"). For each store
 * the adapter provides, every method core declares an `io` slot for: an expired deadline or an aborted signal, handed in either
 * as the bound context of core's guard or as the call's own `io`, fails with TimeoutError or CancelledError and the adapter
 * method is never called; a live `io` reaches the adapter at the declared slot and the real store still answers as it did
 * without it. An adapter that ignores `io` passes: the guarantee is core's, not the driver's.
 */
export function runIoDeadlineContractTests(label: string, options: IoDeadlineContractOptions): void {
  const requester: JobRequester = options.requester ?? { scope: "system" }
  const stores = [
    ["job store", options.jobStore, IO_PORT_SPECS.jobStore],
    ["schedule store", options.scheduleStore, IO_PORT_SPECS.scheduleStore],
    ["workflow store", options.workflowStore, IO_PORT_SPECS.workflowStore],
  ] as const

  describe(`I/O deadline contract: ${label}`, { concurrent: false }, () => {
    for (const [name, store, spec] of stores) {
      if (store === undefined) continue
      // From the spec, not the store: an adapter may be built lazily, once its database exists.
      const methods = Object.entries(spec as Readonly<Record<string, IoSlot>>)

      describe(name, () => {
        it.each(methods)("fails %s before the adapter on an expired deadline or an aborted signal, bound or per call", async (method, slot) => {
          // An optional method the adapter does not implement has no I/O to guard.
          if (typeof (store as unknown as Record<string, unknown>)[method] !== "function") return
          for (const [bound, error] of [[expired(), TimeoutError], [aborted(), CancelledError]] as const) {
            const { observed, calls } = observe(store as object)
            const guarded = guardIo(observed, spec as never, { clock: wallClock, io: bound }) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
            await expect(guarded[method]!(...placeholderArgs(slot))).rejects.toBeInstanceOf(error)
            expect(calls).toEqual([])
          }
          for (const [perCall, error] of [[expired(), TimeoutError], [aborted(), CancelledError]] as const) {
            const { observed, calls } = observe(store as object)
            const guarded = guardIo(observed, spec as never, { clock: wallClock }) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
            const args = typeof slot === "number" ? [...placeholderArgs(slot), perCall] : [{ io: perCall }]
            await expect(guarded[method]!(...args)).rejects.toBeInstanceOf(error)
            expect(calls).toEqual([])
          }
        })
      })
    }

    if (options.jobStore !== undefined) {
      it("job store: a live io reaches the store in the args and the answers are unchanged", async () => {
        const io = live()
        const { observed, calls } = observe(options.jobStore!)
        const guarded = guardIo(observed, IO_PORT_SPECS.jobStore, { clock: wallClock, io })
        await expect(guarded.getById({ id: "io-contract-missing", requester })).resolves.toBeNull()
        await expect(guarded.findPending({ requester, limit: 1 })).resolves.toEqual([])
        await expect(guarded.claimDue({ requester, workerId: "io-contract", limit: 1, leaseDurationMs: 1_000, requireAuthority: true })).resolves.toEqual([])
        expect(calls.map((call) => call.method)).toEqual(["getById", "findPending", "claimDue"])
        for (const call of calls) expect((call.args[0] as { io?: IoContext }).io).toEqual(io)
        // The same questions without any io answer the same.
        await expect(options.jobStore!.getById({ id: "io-contract-missing", requester })).resolves.toBeNull()
      })
    }

    if (options.scheduleStore !== undefined) {
      it("schedule store: a live io reaches the claim in the args and nothing is claimed", async () => {
        const io = live()
        const { observed, calls } = observe(options.scheduleStore!)
        const guarded = guardIo(observed, IO_PORT_SPECS.scheduleStore, { clock: wallClock, io })
        await expect(guarded.claimDueSchedules({ workerId: "io-contract", limit: 1, leaseDurationMs: 1_000 })).resolves.toEqual([])
        expect(calls).toHaveLength(1)
        expect((calls[0]!.args[0] as { io?: IoContext }).io).toEqual(io)
      })
    }

    if (options.workflowStore !== undefined) {
      it("workflow store: a live io reaches the store as its trailing argument and the answers are unchanged", async () => {
        const io = live()
        const { observed, calls } = observe(options.workflowStore!)
        const guarded = guardIo(observed, IO_PORT_SPECS.workflowStore, { clock: wallClock, io })
        await expect(guarded.get("io-contract-missing")).resolves.toBeNull()
        await expect(guarded.claimDue({ workerId: "io-contract", limit: 1, leaseDurationMs: 1_000, requireAuthority: true })).resolves.toEqual([])
        expect(calls.map((call) => call.method)).toEqual(["get", "claimDue"])
        expect(calls[0]!.args).toEqual(["io-contract-missing", io])
        expect(calls[1]!.args[1]).toEqual(io)
      })
    }
  })
}
