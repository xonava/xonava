import type { Client, EvaluationDetails } from "@openfeature/server-sdk"
import { ErrorCode } from "@openfeature/server-sdk"
import { FrameworkCoreError, NotFoundError, UnavailableError, ValidationError } from "@xonava/core/domain"
import { createGuardedFeatureFlagProvider, toFlatFeatureFlagContext, type FeatureFlagContext, type FeatureFlagFact, type FeatureFlagProvider } from "@xonava/core/feature-flags"
import { systemClock, type Clock } from "@xonava/core/kernel"
import { withResilience, type ResiliencePolicy, type ResilienceRuntime } from "@xonava/core/resilience"
import type { TelemetryPort } from "@xonava/core/telemetry"

/** A flag the bridge may ask the OpenFeature client for. OpenFeature evaluation is typed and needs a default, so both are declared. */
export type OpenFeatureFlagDefinition =
  | { readonly type: "boolean"; readonly default: boolean }
  | { readonly type: "string"; readonly default: string }
  | { readonly type: "number"; readonly default: number }

/** The part of an OpenFeature server `Client` the bridge uses; any `Client` satisfies it. */
export type OpenFeatureEvaluationClient = Pick<Client, "getBooleanDetails" | "getStringDetails" | "getNumberDetails">

export interface OpenFeatureFlagProviderOptions {
  readonly client: OpenFeatureEvaluationClient
  /** Flags the provider serves, by key. A key that is not declared is refused with `NotFoundError`. */
  readonly flags: Readonly<Record<string, OpenFeatureFlagDefinition>>
  /**
   * What an OpenFeature `FLAG_NOT_FOUND` means. `fail` (the default) refuses with `NotFoundError`; `default` serves the flag's
   * declared default with reason `DEFAULT`. Every other OpenFeature error always fails.
   */
  readonly missing?: "fail" | "default"
  /** Deadline and breaker for the client call (a read). Default: a 2000 ms timeout. A timed-out call fails with `TimeoutError`; it cannot be cancelled in the vendor. */
  readonly resilience?: ResiliencePolicy
  readonly resilienceRuntime?: ResilienceRuntime
  /** When set, each fact expires this many milliseconds after it was evaluated, so a caller that caches facts must re-evaluate. */
  readonly ttlMs?: number
  readonly clock?: Clock
  readonly telemetry?: TelemetryPort
}

export const DEFAULT_OPENFEATURE_TIMEOUT_MS = 2000

type Scalar = boolean | string | number

async function callClient(client: OpenFeatureEvaluationClient, key: string, definition: OpenFeatureFlagDefinition, flat: Readonly<Record<string, Scalar>>): Promise<EvaluationDetails<Scalar>> {
  switch (definition.type) {
    case "boolean": return client.getBooleanDetails(key, definition.default, flat)
    case "string": return client.getStringDetails(key, definition.default, flat)
    case "number": return client.getNumberDetails(key, definition.default, flat)
  }
}

function errorFor(code: unknown): Error {
  switch (code) {
    case ErrorCode.TYPE_MISMATCH:
    case ErrorCode.PARSE_ERROR:
    case ErrorCode.INVALID_CONTEXT:
    case ErrorCode.TARGETING_KEY_MISSING:
      return new ValidationError("Feature flag provider returned an invalid fact.")
    case ErrorCode.FLAG_NOT_FOUND:
      return new NotFoundError("Feature flag not found")
    default:
      return new UnavailableError("OpenFeature provider is unavailable")
  }
}

/**
 * A Xonava `FeatureFlagProvider` backed by an OpenFeature client, so an application that uses an OpenFeature vendor feeds
 * Xonava flags from it.
 *
 * - The OpenFeature evaluation context is `toFlatFeatureFlagContext(context)` (see `docs/spec/feature-flags.md`).
 * - Each result is checked against the flag's declared type, then becomes a fact and passes through
 *   `createGuardedFeatureFlagProvider` (core's `validateFeatureFlagFact`, stale-fact re-evaluation, telemetry), so a wrong type,
 *   a blank variant or reason, or a non-finite number is refused exactly as for a native provider.
 * - Fail closed: an OpenFeature `errorCode` (or reason `ERROR`) and a client that throws or exceeds the deadline all refuse;
 *   the client's default value is never mistaken for an answer. `TYPE_MISMATCH`, `PARSE_ERROR`, `INVALID_CONTEXT` and
 *   `TARGETING_KEY_MISSING` map to `ValidationError`, `FLAG_NOT_FOUND` to `NotFoundError` (or the declared default with
 *   `missing: "default"`), every other code to `UnavailableError`, a deadline to `TimeoutError`.
 */
export function createOpenFeatureFlagProvider(options: OpenFeatureFlagProviderOptions): FeatureFlagProvider {
  const clock = options.clock ?? systemClock
  const policy: ResiliencePolicy = options.resilience ?? { timeoutMs: DEFAULT_OPENFEATURE_TIMEOUT_MS }
  const missing = options.missing ?? "fail"
  if (missing !== "fail" && missing !== "default") throw new ValidationError("OpenFeature missing policy must be 'fail' or 'default'.")
  if (options.ttlMs !== undefined && (!Number.isSafeInteger(options.ttlMs) || options.ttlMs <= 0)) throw new ValidationError("OpenFeature ttlMs must be a positive safe integer.")
  const flags = Object.freeze({ ...options.flags })
  for (const [key, definition] of Object.entries(flags)) {
    const valid = definition !== null && typeof definition === "object" && ["boolean", "string", "number"].includes(definition.type) && typeof definition.default === definition.type
    if (!valid) throw new ValidationError(`OpenFeature flag '${key}' must declare a type and a default of that type.`)
  }
  const raw: FeatureFlagProvider = {
    async evaluate(key: string, context: FeatureFlagContext): Promise<FeatureFlagFact> {
      const definition = Object.hasOwn(flags, key) ? flags[key] : undefined
      if (!definition) throw new NotFoundError("Feature flag is not declared")
      const flat = toFlatFeatureFlagContext(context)
      let details: EvaluationDetails<Scalar>
      try {
        details = await withResilience(policy, { kind: "read" }, () => callClient(options.client, key, definition, flat), options.resilienceRuntime)
      } catch (error) {
        throw error instanceof FrameworkCoreError ? error : new UnavailableError("OpenFeature client failed", error)
      }
      if (typeof details !== "object" || details === null) throw new ValidationError("Feature flag provider returned an invalid fact.")
      const evaluatedAt = clock.now()
      if (details.errorCode !== undefined || details.reason === "ERROR") {
        if (details.errorCode === ErrorCode.FLAG_NOT_FOUND && missing === "default") return { key, value: definition.default, reason: "DEFAULT", evaluatedAt, ...(options.ttlMs !== undefined ? { expiresAt: new Date(evaluatedAt.getTime() + options.ttlMs) } : {}) }
        throw errorFor(details.errorCode)
      }
      if (typeof details.value !== definition.type) throw new ValidationError("Feature flag provider returned an invalid fact.")
      return {
        key,
        value: details.value,
        ...(details.variant !== undefined ? { variant: details.variant } : {}),
        reason: details.reason ?? "UNKNOWN",
        evaluatedAt,
        ...(options.ttlMs !== undefined ? { expiresAt: new Date(evaluatedAt.getTime() + options.ttlMs) } : {}),
      }
    },
  }
  return createGuardedFeatureFlagProvider(raw, { ...(options.telemetry !== undefined ? { telemetry: options.telemetry } : {}), clock, source: "openfeature" })
}
