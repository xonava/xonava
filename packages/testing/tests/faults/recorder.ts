import type { PortClass } from "./portClasses"
import { classOf } from "./portClasses"

/** `fail`: throws before the effect. `lost`: the effect happens, then the call throws. `hang`: never answers. */
export type FaultMode = "fail" | "lost" | "hang"
export const FAULT_MODES: readonly FaultMode[] = ["fail", "lost", "hang"]

/** Text every injected error carries. It must never reach a client. */
export const FAULT_TEXT = "FAULT-MARKER"

export interface RecordedCall {
  /** `port.method#n`, where n counts the calls of that method. */
  readonly id: string
  /** `port.method` */
  readonly method: string
  readonly class: PortClass
  /** Whether the port answered with a promise. A synchronous call can only throw. */
  async: boolean
}

/** One broken call: the nth call of the flow. `async` is what the clean run saw; a synchronous call throws instead of rejecting. */
export interface Fault { readonly index: number; readonly mode: FaultMode; readonly async: boolean }

/** What a port hands out, or passes to a callback, that must be recorded too. */
export interface PortSpec {
  readonly name: string
  /** The interfaces of docs/governance/port-classes.json the object implements. */
  readonly ports: readonly string[]
  /** The declared setting that changes a class (`best-effort`). */
  readonly setting?: string
  /** Methods whose result is itself a port. */
  readonly returns?: Readonly<Record<string, (args: readonly unknown[]) => PortSpec>>
  /** Methods that take a callback as first argument and pass a port to it. */
  readonly passes?: Readonly<Record<string, PortSpec>>
}

const isPromise = (value: unknown): value is Promise<unknown> => typeof (value as { then?: unknown } | null)?.then === "function"

/** The abort signal and the deadline a call was given, wherever its arguments carry them. */
function limitsOf(args: readonly unknown[]): { signals: AbortSignal[]; deadlines: number[] } {
  const signals: AbortSignal[] = []
  const deadlines: number[] = []
  const visit = (value: unknown, depth: number): void => {
    if (value instanceof AbortSignal) { signals.push(value); return }
    if (depth === 0 || value === null || typeof value !== "object") return
    const { signal, deadline, io } = value as { signal?: unknown; deadline?: unknown; io?: unknown }
    if (signal instanceof AbortSignal) signals.push(signal)
    const at = typeof deadline === "number" ? deadline : (deadline as { expiresAt?: Date } | undefined)?.expiresAt?.getTime()
    if (at !== undefined) deadlines.push(at)
    visit(io, depth - 1)
  }
  for (const arg of args) visit(arg, 2)
  return { signals, deadlines }
}

export class Recorder {
  readonly calls: RecordedCall[] = []
  /** Set when the fault was injected. */
  injected = false
  private readonly counts = new Map<string, number>()
  private active = false

  constructor(private fault?: Fault) {}

  /** From here on calls are recorded, and the fault can happen. What builds the world is not part of the flow. */
  start(): void { this.active = true }
  /** The outside world works again. */
  heal(): void { this.fault = undefined }
  /** Stops recording: what follows is the test looking at the result. */
  stop(): void { this.active = false }

  wrap<T extends object>(target: T, spec: PortSpec): T {
    const methods = new Map<PropertyKey, unknown>()
    const read = (key: PropertyKey): unknown => {
      const value: unknown = Reflect.get(target, key, target)
      if (typeof key === "symbol" || typeof value !== "function" || key === "constructor") return value
      if (!methods.has(key)) methods.set(key, (...args: unknown[]) => this.call(spec, key as string, value as (...args: unknown[]) => unknown, target, args))
      return methods.get(key)
    }
    // The proxied object is empty, so a frozen port can still be recorded.
    return new Proxy(Object.create(Object.getPrototypeOf(target) as object | null) as T, {
      get: (_empty, key) => read(key),
      has: (_empty, key) => Reflect.has(target, key),
      ownKeys: () => Reflect.ownKeys(target),
      getOwnPropertyDescriptor: (_empty, key) => {
        const own = Reflect.getOwnPropertyDescriptor(target, key)
        return own === undefined ? undefined : { configurable: true, enumerable: own.enumerable ?? false, writable: true, value: read(key) }
      },
    })
  }

  private call(spec: PortSpec, method: string, run: (...args: unknown[]) => unknown, target: object, given: unknown[]): unknown {
    const passed = spec.passes?.[method]
    const args = passed !== undefined && typeof given[0] === "function"
      ? [(port: object, ...rest: unknown[]) => (given[0] as (...args: unknown[]) => unknown)(this.wrap(port, passed), ...rest), ...given.slice(1)]
      : given
    const handOut = (value: unknown): unknown => {
      const child = spec.returns?.[method]
      return child !== undefined && value !== null && typeof value === "object" ? this.wrap(value, child(given)) : value
    }
    const invoke = (): unknown => {
      const value = run.apply(target, args)
      return isPromise(value) ? value.then(handOut) : handOut(value)
    }
    if (!this.active) return invoke()

    const index = this.calls.length
    const name = `${spec.name}.${method}`
    const count = (this.counts.get(name) ?? 0) + 1
    this.counts.set(name, count)
    const call: RecordedCall = { id: `${name}#${count}`, method: name, class: classOf(spec.ports, method, spec.setting), async: false }
    this.calls.push(call)
    const fault = this.fault?.index === index ? this.fault : undefined
    if (fault === undefined) {
      const value = invoke()
      call.async = isPromise(value)
      return value
    }
    this.injected = true
    const failure = (): Error => Object.assign(new Error(`${FAULT_TEXT}: ${call.id} failed on host db-1.internal`), { code: "ECONNRESET" })
    call.async = fault.async
    if (!fault.async) throw failure()
    if (fault.mode === "fail") return Promise.reject(failure())
    if (fault.mode === "lost") return Promise.resolve(invoke()).then(() => { throw failure() })
    const { signals, deadlines } = limitsOf(args)
    return new Promise((_resolve, reject) => {
      for (const signal of signals) {
        if (signal.aborted) reject(signal.reason as Error)
        else signal.addEventListener("abort", () => { reject(signal.reason as Error) }, { once: true })
      }
      for (const deadline of deadlines) setTimeout(() => { reject(failure()) }, Math.max(0, deadline - Date.now()))
    })
  }
}
