import { createNoopTelemetry, type TelemetryPort } from "../telemetry/telemetry"
import type { TracingPort } from "../telemetry/tracing"

export interface OperationServices {
  readonly clock: Clock
  readonly idGenerator: () => string
  readonly telemetry: TelemetryPort
  /** Optional distributed tracing; absent means no spans. Always used through `guardTracing`, so it can never alter a result. */
  readonly tracing?: TracingPort
}

export function createOperationServices(args?: {
  clock?: Clock
  idGenerator?: () => string
  telemetry?: TelemetryPort
  tracing?: TracingPort
}): OperationServices {
  const telemetry=args?.telemetry??createNoopTelemetry()
  return {
    clock: args?.clock ?? { now: () => new Date() },
    idGenerator: args?.idGenerator ?? (() => crypto.randomUUID()),
    telemetry,
    ...(args?.tracing !== undefined ? { tracing: args.tracing } : {}),
  }
}

import type { Clock } from "./deadline"
