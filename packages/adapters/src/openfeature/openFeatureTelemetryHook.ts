import type { EvaluationDetails, FlagValue, Hook, HookContext } from "@openfeature/server-sdk"
import { emitFeatureFlagEvaluation, type FeatureFlagEvaluationObservation } from "@xonava/core/feature-flags"
import { systemClock, type Clock } from "@xonava/core/kernel"
import type { TelemetryPort } from "@xonava/core/telemetry"

export interface OpenFeatureTelemetryHookOptions {
  readonly telemetry: TelemetryPort
  readonly clock?: Clock
}

const STARTED = "xonava.startedAtMs"

/**
 * An OpenFeature hook that reports every evaluation on the client or API it is registered on as core's `feature_flag.evaluated`
 * telemetry event: flag key, outcome, value type, variant, reason, error code and duration. The flag's value, the evaluation
 * context and error messages are never emitted. It runs in `finally`, so it sees successes and failures once, and it cannot
 * affect the evaluation. Register it on a client that is not already backed by `createOpenFeatureFlagProvider` with the same
 * telemetry port, which emits the same event itself.
 */
export function createOpenFeatureTelemetryHook(options: OpenFeatureTelemetryHookOptions): Hook {
  const clock = options.clock ?? systemClock
  return {
    before(hookContext) {
      try { hookContext.hookData.set(STARTED, clock.now().getTime()) } catch { /* observational only */ }
    },
    finally(hookContext: Readonly<HookContext>, details: EvaluationDetails<FlagValue>) {
      try {
        const started = hookContext.hookData.get(STARTED)
        const failed = details.errorCode !== undefined || details.reason === "ERROR"
        const type = hookContext.flagValueType
        const observation: FeatureFlagEvaluationObservation = {
          flagKey: hookContext.flagKey,
          outcome: failed ? "error" : "success",
          source: "openfeature",
          ...(type === "boolean" || type === "string" || type === "number" ? { valueType: type } : {}),
          ...(typeof details.variant === "string" ? { variant: details.variant } : {}),
          ...(typeof details.reason === "string" ? { reason: details.reason } : {}),
          ...(typeof details.errorCode === "string" ? { errorCode: details.errorCode } : {}),
          ...(typeof started === "number" ? { durationMs: clock.now().getTime() - started } : {}),
        }
        emitFeatureFlagEvaluation(options.telemetry, observation, clock.now())
      } catch { /* observational only */ }
    },
  }
}
