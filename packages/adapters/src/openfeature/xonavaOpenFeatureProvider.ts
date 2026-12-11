import {
  FlagNotFoundError,
  GeneralError,
  InvalidContextError,
  ParseError,
  TypeMismatchError,
  type EvaluationContext,
  type JsonValue,
  type Provider,
  type ResolutionDetails,
} from "@openfeature/server-sdk"
import { NotFoundError, ValidationError } from "@xonava/core/domain"
import { MAX_FEATURE_FLAG_KEY_LENGTH, createGuardedFeatureFlagProvider, fromFlatFeatureFlagContext, type FeatureFlagContext, type FeatureFlagFact, type FeatureFlagProvider } from "@xonava/core/feature-flags"
import type { Clock } from "@xonava/core/kernel"
import type { TelemetryPort } from "@xonava/core/telemetry"

export interface XonavaOpenFeatureProviderOptions {
  /** The Xonava flag source OpenFeature consumers read. It is wrapped in core's guard: validation, stale-fact re-evaluation and telemetry. */
  readonly provider: FeatureFlagProvider
  readonly name?: string
  readonly clock?: Clock
  readonly telemetry?: TelemetryPort
}

type ScalarType = "boolean" | "string" | "number"

/**
 * An OpenFeature server `Provider` backed by a Xonava `FeatureFlagProvider`, so OpenFeature consumers read Xonava flags.
 *
 * - The OpenFeature evaluation context must be the flat form of a Xonava context (`fromFlatFeatureFlagContext`): it needs
 *   `xonava.scope.id`, and the scope is trusted only as far as the server code that sets it. A context without a valid scope
 *   resolves to `INVALID_CONTEXT`; the default value is never served in place of a failure.
 * - The fact is validated by core; its value type must equal the requested type (`TYPE_MISMATCH` otherwise). Xonava flags are
 *   scalar, so object evaluation always resolves to `TYPE_MISMATCH`.
 * - Errors map faithfully: not found to `FLAG_NOT_FOUND`, an invalid fact to `PARSE_ERROR`, everything else (unavailable,
 *   timeout, an unknown throw) to `GENERAL`. Messages are fixed, never the provider's own.
 * - The resolution carries `variant`, `reason` (core requires one) and `flagMetadata.evaluatedAt` / `expiresAt` (ISO 8601).
 */
export function createXonavaOpenFeatureProvider(options: XonavaOpenFeatureProviderOptions): Provider {
  const guarded = createGuardedFeatureFlagProvider(options.provider, { ...(options.telemetry !== undefined ? { telemetry: options.telemetry } : {}), ...(options.clock !== undefined ? { clock: options.clock } : {}), source: "openfeature" })

  async function resolve<T extends boolean | string | number>(type: ScalarType, key: string, context: EvaluationContext): Promise<ResolutionDetails<T>> {
    if (typeof key !== "string" || !key.trim() || key.length > MAX_FEATURE_FLAG_KEY_LENGTH) throw new FlagNotFoundError("Feature flag not found")
    let flagContext: FeatureFlagContext
    try { flagContext = fromFlatFeatureFlagContext(context as Readonly<Record<string, unknown>>) } catch { throw new InvalidContextError("Evaluation context is not a valid Xonava context") }
    let fact: FeatureFlagFact
    try { fact = await guarded.evaluate(key, flagContext) } catch (error) {
      if (error instanceof NotFoundError) throw new FlagNotFoundError("Feature flag not found")
      if (error instanceof ValidationError) throw new ParseError("Feature flag provider returned an invalid fact")
      throw new GeneralError("Feature flag evaluation failed")
    }
    if (typeof fact.value !== type) throw new TypeMismatchError(`Feature flag is not a ${type}`)
    return {
      value: fact.value as T,
      ...(fact.variant !== undefined ? { variant: fact.variant } : {}),
      reason: fact.reason,
      flagMetadata: { evaluatedAt: fact.evaluatedAt.toISOString(), ...(fact.expiresAt !== undefined ? { expiresAt: fact.expiresAt.toISOString() } : {}) },
    }
  }

  return {
    metadata: { name: options.name ?? "xonava" },
    runsOn: "server",
    resolveBooleanEvaluation: (key, _default, context) => resolve<boolean>("boolean", key, context),
    resolveStringEvaluation: (key, _default, context) => resolve<string>("string", key, context),
    resolveNumberEvaluation: (key, _default, context) => resolve<number>("number", key, context),
    resolveObjectEvaluation<T extends JsonValue>(): Promise<ResolutionDetails<T>> {
      return Promise.reject(new TypeMismatchError("Xonava feature flags are boolean, string or number; object evaluation is not supported"))
    },
  }
}

