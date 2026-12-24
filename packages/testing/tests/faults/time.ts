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

/** Random values that are the same in every run, so a finding can be repeated. */
function seededRandom(): () => void {
  let state = 1
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return (mixed ^ (mixed >>> 14)) >>> 0
  }
  const fill = <T extends ArrayBufferView | null>(array: T): T => {
    const bytes = array === null ? [] : new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = next() & 0xff
    return array
  }
  const uuid = (): ReturnType<Crypto["randomUUID"]> => {
    const bytes = fill(new Uint8Array(16))
    bytes[6] = (bytes[6]! & 0x0f) | 0x40
    bytes[8] = (bytes[8]! & 0x3f) | 0x80
    const hex = Buffer.from(bytes).toString("hex")
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
  const spies = [vi.spyOn(crypto, "getRandomValues").mockImplementation(fill as never), vi.spyOn(crypto, "randomUUID").mockImplementation(uuid), vi.spyOn(Math, "random").mockImplementation(() => next() / 2 ** 32)]
  return () => { for (const spy of spies) spy.mockRestore() }
}

/** Fakes the clock, the timers and the random values. WebCrypto works on other threads, so its calls are counted: a run that waits for one is not idle. */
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
  const restoreRandom = seededRandom()
  restoreCrypto = () => { restoreRandom(); for (const [name, original] of originals) prototype[name] = original }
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
