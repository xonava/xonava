import { ConfigurationError } from "@xonava/core/domain"
import { assertIoActive, type IoContext } from "@xonava/core/operation"
import type { SourceLagPort, SourceLagReading } from "@xonava/core/persistence"

export interface LagProbeCacheOptions {
  /**
   * How long a lag reading may be reused, in milliseconds. 0 (the default) probes on every read, as before. A positive
   * value shares one probe between the reads inside the window, and between reads that arrive while a probe is running.
   * A reused reading is still safe for a bounded-stale read: it keeps its `observedAtMs`, and the read's lag check adds
   * the time since then, so the lag it proves is never lower than the real one.
   */
  readonly lagProbeTtlMs?: number
}

/** `port` behind a short-lived cache of its last good reading; `ttlMs` of 0 or absent returns `port` unchanged. */
export function cacheLagProbe(port: SourceLagPort, options: LagProbeCacheOptions, clock: () => number = Date.now): SourceLagPort {
  const ttlMs = options.lagProbeTtlMs ?? 0
  if (!Number.isFinite(ttlMs) || ttlMs < 0) throw new ConfigurationError("lagProbeTtlMs must be a non-negative number of milliseconds. Fix: pass 0 to probe on every read, or a positive window.")
  if (ttlMs === 0) return port
  let cached: { readonly reading: SourceLagReading; readonly fetchedAtMs: number } | undefined
  let inFlight: Promise<SourceLagReading> | undefined
  return Object.freeze({
    async readLag(io?: IoContext): Promise<SourceLagReading> {
      assertIoActive(io, { now: () => new Date(clock()) })
      const nowMs = clock()
      if (cached !== undefined && nowMs >= cached.fetchedAtMs && nowMs - cached.fetchedAtMs < ttlMs) return cached.reading
      // The probe is shared, so it runs on nobody's cancellation: each caller still checks its own `io` before and after.
      inFlight ??= port.readLag().then((reading) => {
        if (reading.kind === "lag") cached = { reading, fetchedAtMs: clock() }
        return reading
      }).finally(() => { inFlight = undefined })
      const reading = await inFlight
      assertIoActive(io, { now: () => new Date(clock()) })
      return reading
    },
  })
}
