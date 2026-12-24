import { vi } from "vitest"

/** Every run starts at the same instant; time only moves when nothing else can happen. */
export const START = Date.parse("2026-12-01T09:00:00.000Z")
/** Longer than every lease, back-off and time limit of the flows. A call that has not answered by then never will. */
export const FOREVER_MS = 15 * 60_000
/** Event-loop turns without any progress after which only the clock can move the run. */
const IDLE_TURNS = 4

const turn = setImmediate
let pendingCrypto = 0
let restoreCrypto: (() => void) | undefined

/** Fakes the clock and the timers. WebCrypto works on other threads, so its calls are counted: a run that waits for one is not idle. */
export function startFakeTime(): void {
  vi.useFakeTimers({ now: START, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
  const prototype = Object.getPrototypeOf(crypto.subtle) as Record<string, unknown>
  const originals = ["digest", "sign", "verify", "importKey", "encrypt", "decrypt", "deriveBits", "deriveKey", "generateKey", "exportKey"].map((name) => [name, prototype[name] as (...args: unknown[]) => Promise<unknown>] as const)
  for (const [name, original] of originals) {
    prototype[name] = function counted(this: unknown, ...args: unknown[]) {
      pendingCrypto += 1
      return original.apply(this, args).finally(() => { pendingCrypto -= 1 })
    }
  }
  restoreCrypto = () => { for (const [name, original] of originals) prototype[name] = original }
}

export function stopFakeTime(): void {
  restoreCrypto?.()
  restoreCrypto = undefined
  vi.useRealTimers()
}

/** Lets everything that can happen without time passing happen. */
async function quiet(done: () => boolean = () => false): Promise<void> {
  for (let idle = 0; idle < IDLE_TURNS && !done(); idle = pendingCrypto > 0 ? 0 : idle + 1) await new Promise<void>((resolve) => { turn(resolve) })
}

/** `answered: false` when the promise was still open after {@link FOREVER_MS}. */
export async function settle<T>(work: Promise<T>): Promise<{ readonly answered: true; readonly value: T } | { readonly answered: false }> {
  let result: { answered: true; value: T } | undefined
  let failure: { error: unknown } | undefined
  work.then((value) => { result = { answered: true, value } }, (error: unknown) => { failure = { error } })
  const over = Date.now() + FOREVER_MS
  const done = () => result !== undefined || failure !== undefined
  for (;;) {
    await quiet(done)
    if (failure !== undefined) throw failure.error
    if (result !== undefined) return result
    if (Date.now() >= over || vi.getTimerCount() === 0) return { answered: false }
    vi.advanceTimersToNextTimer()
  }
}

/** Moves the clock on, with the timers that are due on the way. */
export async function pass(ms: number): Promise<void> {
  await quiet()
  await vi.advanceTimersByTimeAsync(ms)
  await quiet()
}

/** The process that ran until now is gone: none of its timers fires again. The clock keeps its time. */
export function dropTimers(): void {
  const now = Date.now()
  vi.clearAllTimers()
  vi.setSystemTime(now)
}
