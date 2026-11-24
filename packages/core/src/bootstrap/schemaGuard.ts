import { ConfigurationError } from "../domain/errors.js"
import { FRAMEWORK_SCHEMA_VERSION_CHECK_KEY, frameworkSchemaCheckKey, type FrameworkStartupCheck } from "./readiness.js"

/**
 * A startup guard for code that has no READY state, such as `CRUD()` handlers and plain stores. `assert()` runs the schema check
 * once and remembers success; a failure is never remembered, so every call fails closed (and re-checks) until the schema is fixed.
 */
export interface SchemaGuard {
  /** The datasource this guard checks, when it was created for one. */
  readonly datasourceKey: string | undefined
  /** Resolves when the schema check passed (at most one check in flight; no query after the first success). */
  assert(): Promise<void>
  /** The same check as a readiness startup check for `FrameworkRuntimeRegistry.readyAfterStartupChecks`; it shares the guard's memo. */
  readonly startupCheck: FrameworkStartupCheck
}

export interface SchemaGuardOptions {
  /**
   * The datasource the check covers. Names the check in readiness (`framework-schema-version:<key>`). Without it the guard still
   * works as a plain `assert()` for stores and handlers, but its `startupCheck` satisfies no readiness requirement.
   */
  readonly datasourceKey?: string
  /** Rejects (for example with a ConfigurationError) when the schema is not usable. */
  readonly check: () => Promise<void>
}

/** Builds a {@link SchemaGuard} around a check. Adapters' `create<Dialect>SchemaGuard` helpers call this with their schema check. */
export function createSchemaGuard(options: SchemaGuardOptions): SchemaGuard {
  if (typeof options?.check !== "function") throw new ConfigurationError("schema guard needs a check function")
  const datasourceKey = options.datasourceKey
  const key = datasourceKey === undefined ? FRAMEWORK_SCHEMA_VERSION_CHECK_KEY : frameworkSchemaCheckKey(datasourceKey)
  let passed = false
  let inFlight: Promise<void> | undefined
  const assert = (): Promise<void> => {
    if (passed) return Promise.resolve()
    inFlight ??= Promise.resolve().then(options.check).then(() => { passed = true }).finally(() => { inFlight = undefined })
    return inFlight
  }
  return Object.freeze({ datasourceKey, assert, startupCheck: Object.freeze({ key, check: assert }) })
}

/** True for a value created by {@link createSchemaGuard}. */
export function isSchemaGuard(value: unknown): value is SchemaGuard {
  return typeof value === "object" && value !== null && typeof (value as SchemaGuard).assert === "function" && "startupCheck" in value
}

/**
 * Returns `target` with every method awaiting the guard before it runs, so the first operation of a store checks the schema and
 * later ones add nothing. Every wrapped method returns a promise (stores' methods already do). `undefined` returns `target` as is.
 */
export function withSchemaGuard<T extends object>(target: T, guard: SchemaGuard | undefined): T {
  if (guard === undefined) return target
  if (!isSchemaGuard(guard)) throw new ConfigurationError("schemaGuard must be created by createSchemaGuard or an adapter's create<Dialect>SchemaGuard")
  return new Proxy(target, {
    get(object, property) {
      const value = Reflect.get(object, property, object) as unknown
      return typeof value === "function" ? async (...args: unknown[]) => { await guard.assert(); return (value as (...a: unknown[]) => unknown).apply(object, args) } : value
    },
  })
}
