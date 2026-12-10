import { emitTelemetry, type TelemetryAttributeValue, type TelemetryPort } from "../telemetry/telemetry"
import { MAX_FEATURE_FLAG_KEY_LENGTH } from "./evaluationContext"

export const FEATURE_FLAG_EVALUATED_EVENT = "feature_flag.evaluated"

/** What one flag evaluation produced, in vendor-neutral terms. The flag's value is deliberately absent: values can be sensitive. */
export interface FeatureFlagEvaluationObservation {
  readonly flagKey: string
  /** `success` (a validated fact, which includes a declared default served for an absent flag) or `error`. */
  readonly outcome: "success" | "error"
  /** Which side of a bridge observed it: a Xonava provider (`native`) or an OpenFeature client or provider (`openfeature`). */
  readonly source: "native" | "openfeature"
  readonly valueType?: "boolean" | "string" | "number"
  readonly variant?: string
  readonly reason?: string
  /** A framework error code or an OpenFeature error code. */
  readonly errorCode?: string
  readonly durationMs?: number
}

const bounded = (value: string): string => (value.length > MAX_FEATURE_FLAG_KEY_LENGTH ? value.slice(0, MAX_FEATURE_FLAG_KEY_LENGTH) : value)

/** Emits `feature_flag.evaluated` (debug on success, warn on error). Best effort: it never throws and never changes the result. */
export function emitFeatureFlagEvaluation(port: TelemetryPort | undefined, observation: FeatureFlagEvaluationObservation, at: Date = new Date()): void {
  if (!port) return
  const attributes: Record<string, TelemetryAttributeValue> = { flagKey: bounded(observation.flagKey), outcome: observation.outcome, source: observation.source }
  if (observation.valueType !== undefined) attributes.valueType = observation.valueType
  if (observation.variant !== undefined) attributes.variant = bounded(observation.variant)
  if (observation.reason !== undefined) attributes.reason = bounded(observation.reason)
  if (observation.errorCode !== undefined) attributes.errorCode = bounded(observation.errorCode)
  if (observation.durationMs !== undefined && Number.isFinite(observation.durationMs)) attributes.durationMs = Math.max(0, observation.durationMs)
  emitTelemetry(port, { name: FEATURE_FLAG_EVALUATED_EVENT, severity: observation.outcome === "error" ? "warn" : "debug", timestamp: at, attributes })
}
