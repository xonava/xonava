import type { IoContext } from "../operation/deadline"
import { assertIoActive } from "../operation/deadline"
import { systemClock, type Clock } from "../kernel/clock"
import { FrameworkCoreError } from "../domain/errors"
import { waitForBestEffort } from "../resilience/bestEffort"
import { emitTelemetry, type TelemetryPort } from "../telemetry/telemetry"
import { validateLiveBatch } from "./liveMessage"

/** A signal that something changed. It carries no data: the client reads again through the normal, authorized route. */
export interface LiveMessage {
  /** The canonical topic: `liveTopicKey` builds it for publishers and for the hub. */
  readonly topic: string
  readonly kind: string
  readonly id?: string
}

/** Fan-out between processes. Delivery is at most once and unordered between publishers. */
export interface LiveBus {
  publish(scopeId: string, messages: readonly LiveMessage[], io?: IoContext): Promise<void>
  subscribe(listener: (scopeId: string, messages: readonly LiveMessage[]) => void): Promise<() => Promise<void>>
}

/** Hands one batch to every listener. A listener that throws affects neither the publisher nor the other listeners. */
export function deliverLiveBatch(
  listeners: Iterable<(scopeId: string, messages: readonly LiveMessage[]) => void>,
  scopeId: string,
  messages: readonly LiveMessage[],
): void {
  for (const listener of [...listeners]) {
    try { listener(scopeId, messages) } catch { /* a listener's failure is its own */ }
  }
}

/** A bus for one process: a single server, a Durable Object, or a test. */
export function createInMemoryLiveBus(options: { readonly clock?: Clock } = {}): LiveBus {
  const clock = options.clock ?? systemClock
  const listeners = new Map<symbol, (scopeId: string, messages: readonly LiveMessage[]) => void>()
  return Object.freeze({
    async publish(scopeId: string, messages: readonly LiveMessage[], io?: IoContext): Promise<void> {
      const batch = validateLiveBatch(scopeId, messages)
      assertIoActive(io, clock)
      deliverLiveBatch(listeners.values(), scopeId, batch)
    },
    async subscribe(listener: (scopeId: string, messages: readonly LiveMessage[]) => void): Promise<() => Promise<void>> {
      const key = Symbol("live-listener")
      listeners.set(key, listener)
      return async () => { listeners.delete(key) }
    },
  })
}

/**
 * Publishes after the work is done, and never fails or holds it back: a bus that fails or does not answer is reported to telemetry,
 * and the wait is bounded. Call it after the commit.
 */
export async function publishLiveSignals(
  bus: Pick<LiveBus, "publish">,
  scopeId: string,
  messages: readonly LiveMessage[],
  options: { readonly telemetry?: TelemetryPort; readonly clock?: Clock } = {},
): Promise<void> {
  try {
    await waitForBestEffort(bus.publish(scopeId, messages))
  } catch (error) {
    emitTelemetry(options.telemetry, { name: "live.publish.failed", severity: "warn", timestamp: (options.clock ?? systemClock).now(), attributes: { errorCode: error instanceof FrameworkCoreError ? error.code : "UNKNOWN" } })
  }
}
