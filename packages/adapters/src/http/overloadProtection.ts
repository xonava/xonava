import { ConfigurationError, FrameworkCoreError, UnavailableError } from "@xonava/core/domain"
import { createBulkhead } from "@xonava/core/resilience"
import { emitTelemetry, explicitlySafeTelemetryAttributes, type TelemetryPort } from "@xonava/core/telemetry"
import { createFrameworkErrorHandler } from "./handleFrameworkCoreError"

const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 60_000

/** Exact pathnames that are never refused unless `healthPaths` replaces them. */
export const DEFAULT_HEALTH_PATHS: readonly string[] = Object.freeze(["/health", "/healthz", "/ready", "/readyz", "/live", "/livez"])

export interface OverloadProtectionOptions {
  /** Requests this process works on at once. Further requests are refused, not queued. */
  readonly maxInFlight: number
  /** How many of `maxInFlight` only essential requests may use. Default 0. */
  readonly essentialReserve?: number
  /** Marks routes that may use the reserve and are not refused for database waits. A throw means not essential. */
  readonly isEssential?: (request: Request) => boolean
  /** Callers waiting for a database connection now, for example `() => pool.waitingCount`. Needs `maxDatabaseWaiting`. */
  readonly databaseWaiting?: () => number
  /** Requests are refused while more callers than this are waiting. Needs `databaseWaiting`. */
  readonly maxDatabaseWaiting?: number
  /** Exact pathnames of health and readiness routes: never refused and never counted. */
  readonly healthPaths?: readonly string[]
  /** `Retry-After` on a refusal, in seconds. Default 1. */
  readonly retryAfterSeconds?: number
  /**
   * A response body whose client takes no chunk for this long is cancelled and its slot released. Restarted by every chunk,
   * so a long stream that keeps moving completes. Default 60000.
   */
  readonly streamIdleTimeoutMs?: number
  /** Cancels a response body still unfinished this long after the handler returned, however steadily it moves. Off by default. */
  readonly streamTotalTimeoutMs?: number
  /** Receives one `overload.refused` event per refusal. */
  readonly telemetry?: TelemetryPort
}

export type OverloadRefusalReason = "in_flight" | "database_wait"

export interface OverloadStats {
  readonly inFlight: number
  readonly essentialInFlight: number
  /** Refusals since creation. */
  readonly refused: Readonly<Record<OverloadRefusalReason, number>>
}

export interface OverloadProtection {
  /** Runs `work` holding a slot, or answers 503 without calling it. */
  handle(request: Request, work: () => Response | Promise<Response>): Promise<Response>
  /** `handle` around a Fetch-style handler. */
  protect<TArgs extends unknown[]>(handler: (request: Request, ...args: TArgs) => Response | Promise<Response>): (request: Request, ...args: TArgs) => Promise<Response>
  stats(): OverloadStats
}

function assertInteger(name: string, value: number, minimum: number, maximum = Number.MAX_SAFE_INTEGER): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new ConfigurationError(`Overload protection ${name} must be an integer from ${minimum} to ${maximum}. Fix: pass a valid ${name}.`)
  }
}

const unref = (timer: unknown): void => (timer as { unref?: () => void }).unref?.()

/** Releases when the body ends, fails or is cancelled, when the request is aborted, or when a time limit passes. */
function releaseWithBody(body: ReadableStream<Uint8Array>, signal: AbortSignal, idleMs: number, totalMs: number | undefined, release: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  let settled = false
  let idle: ReturnType<typeof setTimeout> | undefined
  let total: ReturnType<typeof setTimeout> | undefined
  let abandon = (): void => {}
  const finish = (): void => {
    if (settled) return
    settled = true
    clearTimeout(idle)
    clearTimeout(total)
    signal.removeEventListener("abort", abandon)
    release()
  }
  const restartIdle = (): void => {
    if (settled) return
    clearTimeout(idle)
    idle = setTimeout(abandon, idleMs)
    unref(idle)
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      abandon = () => {
        finish()
        controller.error(new UnavailableError("Response was abandoned"))
        void reader.cancel().catch(() => undefined)
      }
      restartIdle()
      if (totalMs !== undefined) {
        total = setTimeout(abandon, totalMs)
        unref(total)
      }
      if (signal.aborted) abandon()
      else signal.addEventListener("abort", abandon, { once: true })
    },
    async pull(controller) {
      try {
        const next = await reader.read()
        if (!next.done) {
          restartIdle()
          return controller.enqueue(next.value)
        }
        finish()
        controller.close()
      } catch (error) {
        finish()
        controller.error(error)
      }
    },
    cancel(reason) {
      finish()
      return reader.cancel(reason)
    },
  }, { highWaterMark: 0 })
}

/**
 * Opt-in load shedding for one process. It runs before authentication, because session lookup is itself work a saturated
 * process cannot take on; a refusal therefore says only that the server is busy.
 */
export function createOverloadProtection(options: OverloadProtectionOptions): OverloadProtection {
  const { maxInFlight, essentialReserve = 0, retryAfterSeconds = 1, streamIdleTimeoutMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS, streamTotalTimeoutMs, databaseWaiting, maxDatabaseWaiting } = options
  assertInteger("maxInFlight", maxInFlight, 1, 1_000_000)
  assertInteger("essentialReserve", essentialReserve, 0, maxInFlight - 1)
  assertInteger("retryAfterSeconds", retryAfterSeconds, 0, 86_400)
  assertInteger("streamIdleTimeoutMs", streamIdleTimeoutMs, 1, 2_147_483_647)
  if (streamTotalTimeoutMs !== undefined) assertInteger("streamTotalTimeoutMs", streamTotalTimeoutMs, 1, 2_147_483_647)
  if ((databaseWaiting === undefined) !== (maxDatabaseWaiting === undefined)) {
    throw new ConfigurationError("Overload protection databaseWaiting and maxDatabaseWaiting are set together. Fix: pass both or neither.")
  }
  if (maxDatabaseWaiting !== undefined) assertInteger("maxDatabaseWaiting", maxDatabaseWaiting, 0)
  const healthPaths = new Set(options.healthPaths ?? DEFAULT_HEALTH_PATHS)
  // The one limiter. It never queues: a request that must wait is better retried against another process.
  const bulkhead = createBulkhead(maxInFlight, 0)
  let essentialInFlight = 0
  const refused: Record<OverloadRefusalReason, number> = { in_flight: 0, database_wait: 0 }
  const errors = createFrameworkErrorHandler()

  const isEssential = (request: Request): boolean => {
    try { return options.isEssential?.(request) === true } catch { return false }
  }
  // An unreadable or nonsensical probe refuses: admitting on unknown pressure would defeat the limit.
  const databaseSaturated = (): boolean => {
    if (!databaseWaiting) return false
    try {
      const waiting = databaseWaiting()
      return !(waiting >= 0 && waiting <= maxDatabaseWaiting!)
    } catch {
      return true
    }
  }
  const refuse = (reason: OverloadRefusalReason, essential: boolean): Response => {
    refused[reason]++
    emitTelemetry(options.telemetry, { name: "overload.refused", severity: "warn", timestamp: new Date(), attributes: explicitlySafeTelemetryAttributes({ reason, priority: essential ? "essential" : "normal", inFlight: bulkhead.active }) })
    const response = errors(new FrameworkCoreError("Service is overloaded", "UNAVAILABLE", undefined, { retryAfterSeconds }))
    response.headers.set("cache-control", "no-store")
    return response
  }

  const handle = async (request: Request, work: () => Response | Promise<Response>): Promise<Response> => {
    if (healthPaths.has(new URL(request.url).pathname)) return work()
    const essential = isEssential(request)
    const limit = essential ? maxInFlight : maxInFlight - essentialReserve
    if ((essential ? bulkhead.active : bulkhead.active - essentialInFlight) >= limit || bulkhead.active >= maxInFlight) return refuse("in_flight", essential)
    if (!essential && databaseSaturated()) return refuse("database_wait", essential)
    // A free slot is taken synchronously by acquire, so no other request can pass the checks above in between.
    const slot = bulkhead.acquire()
    if (essential) essentialInFlight++
    const releaseSlot = await slot
    let held = true
    const release = (): void => {
      if (!held) return
      held = false
      if (essential) essentialInFlight--
      releaseSlot()
    }
    try {
      const response = await work()
      if (!response.body) {
        release()
        return response
      }
      return new Response(releaseWithBody(response.body, request.signal, streamIdleTimeoutMs, streamTotalTimeoutMs, release), response)
    } catch (error) {
      release()
      throw error
    }
  }

  return {
    handle,
    protect: (handler) => (request, ...args) => handle(request, () => handler(request, ...args)),
    stats: () => ({ inFlight: bulkhead.active, essentialInFlight, refused: { ...refused } }),
  }
}
