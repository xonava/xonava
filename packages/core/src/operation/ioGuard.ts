import { systemClock } from "../kernel/clock"
import { assertIoActive, type Clock, type ExecutionDeadline, type IoContext } from "./deadline"

/**
 * Where a port method takes its `io`, one convention per port style:
 * - a number `n`: the optional trailing positional parameter at index `n` (`findById(id, io?)` is `1`);
 * - `{ field: n }`: the `io` field of the arguments object at index `n` (`claimDueSchedules(args)` is `{ field: 0 }`).
 */
export type IoSlot = number | { readonly field: number }

type PromiseMethodKeys<T> = {
  [K in keyof T]-?: NonNullable<T[K]> extends (...args: never[]) => Promise<unknown> ? K : never
}[keyof T]

/**
 * The slot of every Promise-returning method of `T` (an optional method gets an optional entry). Adding a method to a port
 * without declaring its slot fails to compile, so a port cannot grow an unguarded I/O method unnoticed.
 */
export type IoSpec<T> = { readonly [K in keyof T as K extends PromiseMethodKeys<T> ? K : never]: IoSlot }

/** What a guard needs: the clock for deadline checks and the `io` it binds to every call (a dispatcher's stop signal, an operation's own). */
export interface IoGuardBinding {
  readonly clock: Clock
  readonly io?: IoContext
}

/** The binding of a run: its clock, and its own signal and deadline as the `io` every guarded call carries. */
export function ioBindingOf(operation: { readonly services: { readonly clock: Clock }; readonly signal: AbortSignal; readonly deadline: ExecutionDeadline }): IoGuardBinding {
  return { clock: operation.services.clock, io: { signal: operation.signal, deadline: operation.deadline } }
}

/** Combines two contexts: both signals apply (either aborts) and the earlier deadline wins. */
export function mergeIoContext(first: IoContext | undefined, second: IoContext): IoContext
export function mergeIoContext(first: IoContext | undefined, second: IoContext | undefined): IoContext | undefined
export function mergeIoContext(first: IoContext | undefined, second: IoContext | undefined): IoContext | undefined {
  if (first === undefined) return second
  if (second === undefined || first === second) return first
  const signal = first.signal === undefined ? second.signal : second.signal === undefined || first.signal === second.signal ? first.signal : AbortSignal.any([first.signal, second.signal])
  const deadline = earlierDeadline(first.deadline, second.deadline)
  if (signal === undefined && deadline === undefined) return undefined
  return Object.freeze({ ...(signal !== undefined ? { signal } : {}), ...(deadline !== undefined ? { deadline } : {}) })
}

function earlierDeadline(first: ExecutionDeadline | undefined, second: ExecutionDeadline | undefined): ExecutionDeadline | undefined {
  if (first === undefined) return second
  if (second === undefined) return first
  return first.expiresAt.getTime() <= second.expiresAt.getTime() ? first : second
}

function explicitIo(args: readonly unknown[], slot: IoSlot): IoContext | undefined {
  if (typeof slot === "number") return args[slot] as IoContext | undefined
  const container = args[slot.field]
  return typeof container === "object" && container !== null ? (container as { io?: IoContext }).io : undefined
}

function withIo(args: readonly unknown[], slot: IoSlot, io: IoContext): unknown[] {
  if (typeof slot === "number") {
    const next = args.slice(0, slot)
    while (next.length < slot) next.push(undefined)
    next.push(io)
    return next
  }
  const container = args[slot.field]
  const next = [...args]
  // An absent or non-object arguments value is the adapter's own validation error to raise, not the guard's.
  if (typeof container === "object" && container !== null) next[slot.field] = { ...container, io }
  return next
}

/**
 * A view of `target` whose property reads go through `read`. The shell is an empty object, so a frozen target (the common
 * case for a store or provider) never trips a Proxy invariant when `read` returns a wrapper instead of the raw method.
 */
export function createReadThroughView<T extends object>(target: T, read: (property: string | symbol) => unknown): T {
  return new Proxy({} as T, {
    get: (_shell, property) => read(property),
    has: (_shell, property) => Reflect.has(target, property),
    ownKeys: () => Reflect.ownKeys(target),
    // A descriptor must not hand out the raw method: its value is the same wrapped one a property read returns.
    getOwnPropertyDescriptor: (_shell, property) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, property)
      if (!descriptor) return undefined
      if ("value" in descriptor) return { ...descriptor, value: read(property), configurable: true }
      return { enumerable: descriptor.enumerable ?? false, configurable: true, get: () => read(property) }
    },
    getPrototypeOf: () => Reflect.getPrototypeOf(target),
    set: (_shell, property, value) => Reflect.set(target, property, value, target),
    defineProperty: () => false,
    deleteProperty: () => false,
  })
}

/**
 * The single core-side pre-I/O guard. Returns a view of `port` whose spec'd methods first run `assertIoActive` on the merged
 * bound and per-call `io`, and reject without calling the adapter when the deadline has passed or the signal is aborted. The
 * adapter then receives the merged `io`, so an adapter that honours it can cancel in flight; one that ignores it is still
 * stopped before the I/O starts. Everything else on the port (properties, unspec'd methods) passes through unchanged.
 */
export function guardIo<T extends object>(port: T, spec: IoSpec<T>, binding: IoGuardBinding): T {
  const wrappers = new Map<string | symbol, unknown>()
  return createReadThroughView(port, (property) => {
    const value: unknown = Reflect.get(port, property, port)
    if (typeof value !== "function") return value
    const cached = wrappers.get(property)
    if (cached !== undefined) return cached
    const slot = Object.hasOwn(spec, property) ? (spec as Readonly<Record<string | symbol, IoSlot>>)[property] : undefined
    const wrapper = slot === undefined
      ? (...args: unknown[]): unknown => Reflect.apply(value, port, args)
      : guardedCall(port, value as (...args: unknown[]) => unknown, slot, binding)
    wrappers.set(property, wrapper)
    return wrapper
  })
}

/**
 * One guarded method call: the merged bound and per-call `io` is checked before `method` runs, and `method` receives it at
 * `slot`. A failed check rejects without calling `method`. Shared by `guardIo` and the persistence guard's batch methods.
 */
export function guardedCall(target: object, method: (...args: unknown[]) => unknown, slot: IoSlot, binding: IoGuardBinding): (...args: unknown[]) => Promise<unknown> {
  return (...args: unknown[]): Promise<unknown> => {
    const io = mergeIoContext(binding.io, explicitIo(args, slot))
    try {
      assertIoActive(io, binding.clock)
    } catch (error) {
      return Promise.reject(error)
    }
    return Reflect.apply(method, target, io === undefined ? args : withIo(args, slot, io)) as Promise<unknown>
  }
}

/**
 * The stop-signal form of the guard, for dispatchers and runners: `port` as seen through `signal`, so every spec'd call made
 * through the result fails before its I/O once the signal fires. Without a signal the port is returned as it is.
 */
export function guardStop<T extends object>(port: T, spec: IoSpec<T>, signal: AbortSignal | undefined, clock: Clock = systemClock): T {
  return signal === undefined ? port : guardIo(port, spec, { clock, io: { signal } })
}
