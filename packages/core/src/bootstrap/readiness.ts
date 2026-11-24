import { ConfigurationError } from "../domain/errors.js"
import type { CompiledFrameworkPlan } from "./compiledPlan.js"

/**
 * Readiness key prefix of the framework schema version check. The compiler adds one requirement per datasource of the plan, keyed
 * `framework-schema-version:<datasource key>` (see {@link frameworkSchemaCheckKey}); only a passed startup check with that key
 * satisfies it (see `FrameworkRuntimeRegistry.readyAfterStartupChecks`): it cannot be declared by a definition or claimed through
 * `satisfiedReadiness`, and a check for one datasource never satisfies another.
 *
 * Used bare, this key is the legacy aggregate check: `readyAfterStartupChecks` maps it to the datasource of a plan that declares
 * exactly one, and it satisfies nothing in a plan with several datasources. Pass the datasource key to the adapter's check instead.
 *
 * @deprecated As a check key for new code: use {@link frameworkSchemaCheckKey}. Kept for one minor version.
 */
export const FRAMEWORK_SCHEMA_VERSION_CHECK_KEY = "framework-schema-version"

/** Readiness requirement key of the framework schema check for one datasource: `framework-schema-version:<datasource key>`. */
export function frameworkSchemaCheckKey(datasourceKey: string): string {
  if (typeof datasourceKey !== "string" || !datasourceKey.trim()) throw new ConfigurationError("framework schema check needs a non-empty datasource key")
  return `${FRAMEWORK_SCHEMA_VERSION_CHECK_KEY}:${datasourceKey}`
}

/** True for the legacy aggregate key and for every per-datasource key; these are satisfied only by a passed startup check. */
export function isFrameworkSchemaCheckKey(key: string): boolean {
  return key === FRAMEWORK_SCHEMA_VERSION_CHECK_KEY || key.startsWith(`${FRAMEWORK_SCHEMA_VERSION_CHECK_KEY}:`)
}

export function assertFrameworkReady(plan: CompiledFrameworkPlan, satisfied: ReadonlySet<string>): void {
  const missing = plan.readiness.requirements.filter((requirement) => !satisfied.has(requirement.key))
  if (missing.length) throw new ConfigurationError(`framework readiness requirements missing: ${missing.map((item) => item.key).join(", ")}`)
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
    if (keys.has(item.key)) throw new ConfigurationError(`duplicate framework startup check ${item.key}`)
    keys.add(item.key)
  }
  for (const item of checks) await item.check()
  return keys
}
