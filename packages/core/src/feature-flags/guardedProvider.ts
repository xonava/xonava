import { FrameworkCoreError, UnavailableError, ValidationError } from "../domain/errors"
import type { Clock } from "../kernel/clock"
import { systemClock } from "../kernel/clock"
import type { TelemetryPort } from "../telemetry/telemetry"
import { MAX_FEATURE_FLAG_KEY_LENGTH, validateFeatureFlagContext } from "./evaluationContext"
import { emitFeatureFlagEvaluation } from "./evaluationTelemetry"
import { validateFeatureFlagFact, type FeatureFlagContext, type FeatureFlagFact, type FeatureFlagProvider } from "./featureFlags"

export interface GuardedFeatureFlagProviderOptions {
  readonly telemetry?: TelemetryPort
  readonly clock?: Clock
  /** Reported as the telemetry `source`. Defaults to `native`. */
  readonly source?: "native" | "openfeature"
}

const guarded = new WeakSet<object>()

/**
 * Wraps any `FeatureFlagProvider` in the contract core enforces, in one place for every provider (native, or a bridge):
 * the flag key and the context are validated before the provider is called; the returned fact must pass
 * `validateFeatureFlagFact` for exactly that key; a fact whose `expiresAt` has passed on the trusted clock is re-evaluated once
 * and refused as stale if it is still expired; a provider that throws is surfaced as a framework error (a framework error is
 * rethrown unchanged, anything else becomes `UnavailableError` with the original as its cause). Each evaluation emits
 * `feature_flag.evaluated` to the optional telemetry port. Feature facts never replace permission checks.
 * A provider this function already returned is given back as it is, so an evaluation is checked and reported once.
 */
export function createGuardedFeatureFlagProvider(provider: FeatureFlagProvider, options: GuardedFeatureFlagProviderOptions = {}): FeatureFlagProvider {
  if (guarded.has(provider)) return provider
  const clock = options.clock ?? systemClock
  const source = options.source ?? "native"
  const evaluateOnce = async (key: string, context: FeatureFlagContext): Promise<FeatureFlagFact> => {
    let fact: FeatureFlagFact
    try { fact = await provider.evaluate(key, context) } catch (error) {
      if (error instanceof FrameworkCoreError) throw error
      throw new UnavailableError("Feature flag provider failed", error)
    }
    return validateFeatureFlagFact(fact, key)
  }
  const view: FeatureFlagProvider = {
    async evaluate(key, context) {
      const startedAt = clock.now().getTime()
      const observe = (fact: FeatureFlagFact | undefined, errorCode?: string): void => emitFeatureFlagEvaluation(options.telemetry, {
        flagKey: typeof key === "string" ? key : "",
        outcome: fact ? "success" : "error",
        source,
        ...(fact ? { valueType: typeof fact.value as "boolean" | "string" | "number", reason: fact.reason, ...(fact.variant !== undefined ? { variant: fact.variant } : {}) } : {}),
        ...(errorCode !== undefined ? { errorCode } : {}),
        durationMs: clock.now().getTime() - startedAt,
      }, clock.now())
      try {
        if (typeof key !== "string" || !key.trim() || key.length > MAX_FEATURE_FLAG_KEY_LENGTH) throw new ValidationError("Feature flag key is invalid.")
        const valid = validateFeatureFlagContext(context)
        let fact = await evaluateOnce(key, valid)
        if (fact.expiresAt !== undefined && fact.expiresAt.getTime() <= clock.now().getTime()) {
          fact = await evaluateOnce(key, valid)
          if (fact.expiresAt !== undefined && fact.expiresAt.getTime() <= clock.now().getTime()) throw new UnavailableError("Feature flag provider returned a stale fact")
        }
        observe(fact)
        return fact
      } catch (error) {
        observe(undefined, error instanceof FrameworkCoreError ? error.code : "UNKNOWN")
        throw error
      }
    },
  }
  guarded.add(view)
  return view
}
