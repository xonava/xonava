import { ConfigurationError } from "../domain/errors"
import { abortableSleep } from "./abortableSleep"

const DEFAULT_IDLE_BACKOFF_MULTIPLIER = 2

export interface DispatchLoopOptions {
  /** One dispatch tick, for example `() => dispatchDueJobs(config)`. An empty claim (`claimed === 0`) counts as idle. */
  tick: () => Promise<{ readonly claimed: number }>
  /** The wait after a tick that claimed work, in milliseconds. */
  pollIntervalMs: number
  /**
   * The longest wait after consecutive idle ticks (default `pollIntervalMs`: no backoff). Each idle tick multiplies the wait
   * by `idleBackoffMultiplier` until it reaches this cap, and a tick that claims work returns it to `pollIntervalMs`.
   */
  maxIdleIntervalMs?: number
  /** The growth of the wait per idle tick (default 2). */
  idleBackoffMultiplier?: number
  /** Randomises each wait by up to this fraction either way (0 to 1, default 0), so workers started together drift apart. */
  jitter?: number
  /** Stops the loop: the current wait ends at once and no further tick starts. A tick already running is awaited. */
  signal: AbortSignal
  /** Receives a tick's failure. The loop goes on and treats a failed tick as idle, so a failing database is not polled faster. */
  onError?: (error: unknown) => void
  /** Source of jitter in [0, 1); injectable for deterministic tests. */
  random?: () => number
  /** Replaces the timer-backed wait, for deterministic tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

const MAX_LOOP_INTERVAL_MS = 2_147_483_647

/** The wait that follows an idle tick: `current` grown by `multiplier`, never above `max`, and never below `base`. */
function nextIdleInterval(current: number, base: number, max: number, multiplier: number): number {
  return Math.min(max, Math.max(base, Math.ceil(current * multiplier)))
}

/**
 * Runs `tick` until `signal` aborts, waiting `pollIntervalMs` after a tick that claimed work and longer (up to
 * `maxIdleIntervalMs`) after each consecutive empty one, so an idle worker's polls per second fall as its idle time grows.
 * Resolves once the signal has aborted and the running tick, if any, has finished. Never throws: a failed tick goes to `onError`.
 */
export async function runDispatchLoop(options: DispatchLoopOptions): Promise<void> {
  const { pollIntervalMs, signal } = options
  const maxIdle = options.maxIdleIntervalMs ?? pollIntervalMs
  const multiplier = options.idleBackoffMultiplier ?? DEFAULT_IDLE_BACKOFF_MULTIPLIER
  const jitter = options.jitter ?? 0
  if (typeof options.tick !== "function") throw new ConfigurationError("runDispatchLoop tick must be a function")
  if (!(signal instanceof AbortSignal)) throw new ConfigurationError("runDispatchLoop signal must be an AbortSignal")
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1 || pollIntervalMs > MAX_LOOP_INTERVAL_MS) throw new ConfigurationError("pollIntervalMs must be a positive integer within the platform timer limit. Fix: set pollIntervalMs to a whole number of milliseconds from 1 to 2147483647.")
  if (!Number.isSafeInteger(maxIdle) || maxIdle < pollIntervalMs || maxIdle > MAX_LOOP_INTERVAL_MS) throw new ConfigurationError("maxIdleIntervalMs must be an integer from pollIntervalMs to the platform timer limit. Fix: set maxIdleIntervalMs between pollIntervalMs and 2147483647, or remove it to disable backoff.")
  if (!Number.isFinite(multiplier) || multiplier < 1) throw new ConfigurationError("idleBackoffMultiplier must be a number of at least 1. Fix: set idleBackoffMultiplier to 1 (no backoff) or more.")
  if (!Number.isFinite(jitter) || jitter < 0 || jitter > 1) throw new ConfigurationError("jitter must be a number from 0 to 1. Fix: set jitter between 0 and 1.")
  const random = options.random ?? Math.random
  const sleep = options.sleep ?? abortableSleep
  let wait = pollIntervalMs
  while (!signal.aborted) {
    let busy = false
    try {
      busy = (await options.tick()).claimed > 0
    } catch (error) {
      try { options.onError?.(error) } catch { /* a throwing reporter must not stop the loop */ }
    }
    wait = busy ? pollIntervalMs : nextIdleInterval(wait, pollIntervalMs, maxIdle, multiplier)
    if (signal.aborted) break
    const spread = jitter === 0 ? 0 : (random() * 2 - 1) * jitter
    await sleep(Math.min(MAX_LOOP_INTERVAL_MS, Math.max(1, Math.round(wait * (1 + spread)))), signal)
  }
}
