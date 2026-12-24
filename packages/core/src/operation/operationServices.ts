import { createNoopTelemetry, type TelemetryPort } from "../telemetry/telemetry"
import type { MetricsPort } from "../telemetry/metrics"
import type { TracingPort } from "../telemetry/tracing"

export interface OperationServices {
  readonly clock: Clock
  readonly idGenerator: () => string
  readonly telemetry: TelemetryPort
  /** Optional distributed tracing; absent means no spans. Always used through `guardTracing`, so it can never alter a result. */
  readonly tracing?: TracingPort
  /** Optional metrics; absent means none. Always recorded through `guardMetrics`. */
  readonly metrics?: MetricsPort
}

export function createOperationServices(args?: {
  clock?: Clock
  idGenerator?: () => string
  telemetry?: TelemetryPort
  tracing?: TracingPort
  metrics?: MetricsPort
}): OperationServices {
  const telemetry=args?.telemetry??createNoopTelemetry()
  return {
    clock: args?.clock ?? { now: () => new Date() },
    idGenerator: args?.idGenerator ?? (() => crypto.randomUUID()),
    telemetry,
    ...(args?.tracing !== undefined ? { tracing: args.tracing } : {}),
    ...(args?.metrics !== undefined ? { metrics: args.metrics } : {}),
  }
}

import type { Clock } from "./deadline"
