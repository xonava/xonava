import { ConfigurationError } from "../domain/errors.js"
import type { CompiledFrameworkPlan } from "./compiledPlan.js"

/**
 * Readiness key prefix of the framework schema version check. The compiler adds one requirement per datasource of the plan, keyed
 * `framework-schema-version:<datasource key>` (see {@link frameworkSchemaCheckKey}); only a passed startup check with that key
 * satisfies it (see `FrameworkRuntimeRegistry.readyAfterStartupChecks`): it cannot be declared by a definition or claimed through
 * `satisfiedReadiness`, and a check for one datasource never satisfies another.
 *
 * The bare prefix is never a readiness requirement: a startup check keyed with it (a check created without `datasourceKey`)
 * satisfies nothing. Pass the datasource key to the adapter's check, or use {@link frameworkSchemaCheckKey} for the key.
 */
export const FRAMEWORK_SCHEMA_VERSION_CHECK_KEY = "framework-schema-version"

/** Readiness requirement key of the framework schema check for one datasource: `framework-schema-version:<datasource key>`. */
export function frameworkSchemaCheckKey(datasourceKey: string): string {
  if (typeof datasourceKey !== "string" || !datasourceKey.trim()) throw new ConfigurationError("framework schema check needs a non-empty datasource key")
  return `${FRAMEWORK_SCHEMA_VERSION_CHECK_KEY}:${datasourceKey}`
}

/** True for the bare prefix and for every per-datasource key; a caller can never claim these through `satisfiedReadiness`. */
export function isFrameworkSchemaCheckKey(key: string): boolean {
  return key === FRAMEWORK_SCHEMA_VERSION_CHECK_KEY || key.startsWith(`${FRAMEWORK_SCHEMA_VERSION_CHECK_KEY}:`)
}

/**
 * Readiness key prefix of the legacy idempotency scope check. The compiler adds one requirement per datasource of the plan, keyed
 * `framework-idempotency-scopes:<datasource key>` (see {@link frameworkIdempotencyScopesCheckKey}). Only a passed startup check
 * with that key satisfies it: the adapter's check refuses to pass while an idempotency or job row still carries the removed
 * `tenant:` scope encoding, until `migrateLegacyIdempotencyScopes` has rewritten it. It cannot be declared by a definition or
 * claimed through `satisfiedReadiness`.
 */
export const FRAMEWORK_IDEMPOTENCY_SCOPES_CHECK_KEY = "framework-idempotency-scopes"

/** Readiness requirement key of the legacy idempotency scope check for one datasource: `framework-idempotency-scopes:<datasource key>`. */
export function frameworkIdempotencyScopesCheckKey(datasourceKey: string): string {
  if (typeof datasourceKey !== "string" || !datasourceKey.trim()) throw new ConfigurationError("framework idempotency scopes check needs a non-empty datasource key")
  return `${FRAMEWORK_IDEMPOTENCY_SCOPES_CHECK_KEY}:${datasourceKey}`
}

/** True for the bare prefix and for every per-datasource key; a caller can never claim these through `satisfiedReadiness`. */
export function isFrameworkIdempotencyScopesCheckKey(key: string): boolean {
  return key === FRAMEWORK_IDEMPOTENCY_SCOPES_CHECK_KEY || key.startsWith(`${FRAMEWORK_IDEMPOTENCY_SCOPES_CHECK_KEY}:`)
}

export function assertFrameworkReady(plan: CompiledFrameworkPlan, satisfied: ReadonlySet<string>): void {
  const missing = plan.readiness.requirements.filter((requirement) => !satisfied.has(requirement.key))
  if (missing.length) throw new ConfigurationError(`Framework is not ready: readiness requirements are unmet (${missing.map((item) => item.key).join(", ")}). Fix: run the startup checks for these requirements and pass them to readyAfterStartupChecks.`)
}

export function requiredReadinessKeys(plan: CompiledFrameworkPlan): ReadonlySet<string> {
  return new Set(plan.readiness.requirements.map(requirement => requirement.key))
}

/**
 * A check run before the runtime becomes READY, such as an adapter's framework schema version check. `check` rejects
 * (for example with a ConfigurationError) to refuse startup; once it resolves, `key` counts as a satisfied readiness requirement.
 */
export interface FrameworkStartupCheck {
  readonly key: string
  check(): Promise<void>
}

/**
 * Runs the startup checks one at a time, in order, and returns their keys. The first failing check rejects with its own error and
 * the later checks do not run. The list is validated before any check runs: every check needs a non-empty key and a `check`
 * function, and keys must be distinct.
 */
export async function runFrameworkStartupChecks(checks: readonly FrameworkStartupCheck[]): Promise<ReadonlySet<string>> {
  if (!Array.isArray(checks)) throw new ConfigurationError("framework startup checks must be an array")
  const keys = new Set<string>()
  for (const item of checks) {
    if (typeof item?.key !== "string" || !item.key.trim() || typeof item.check !== "function") throw new ConfigurationError("framework startup check needs a non-empty key and a check function")
    if (keys.has(item.key)) throw new ConfigurationError(`Startup check ${item.key} is registered twice, so one result would hide the other. Fix: register each startup check key once.`)
    keys.add(item.key)
  }
  for (const item of checks) await item.check()
  return keys
}
