import { ConfigurationError } from "../domain/errors.js"
import type { CompiledFrameworkPlan } from "./compiledPlan.js"
import type { FrameworkDefinitionRegistry } from "./definitionRegistry.js"
import { CERTIFIED_OPERATIONS_CHECK_KEY } from "./certifiedCapabilities.js"
import { assertFrameworkReady, FRAMEWORK_SCHEMA_VERSION_CHECK_KEY, frameworkSchemaCheckKey, isFrameworkSchemaCheckKey, runFrameworkStartupChecks, type FrameworkStartupCheck } from "./readiness.js"

/** Rejects a caller-supplied readiness set that claims the framework schema version check without running it. */
function assertNoClaimedFrameworkSchemaVersion(satisfied: ReadonlySet<string>): void {
  if (satisfied.has(CERTIFIED_OPERATIONS_CHECK_KEY)) throw new ConfigurationError(`readiness ${CERTIFIED_OPERATIONS_CHECK_KEY} is satisfied only by a passed startup check; pass createCertifiedOperationsStartupCheck to readyAfterStartupChecks`)
  for (const key of satisfied) if (isFrameworkSchemaCheckKey(key)) throw new ConfigurationError(`readiness ${key} is satisfied only by a passed startup check; pass the adapter's framework schema check to readyAfterStartupChecks`)
}

export class FrameworkRuntimeRegistry {
  #ready = false
  readonly #ports = new Map<string, unknown>()
  constructor(readonly plan: CompiledFrameworkPlan, readonly definitions: FrameworkDefinitionRegistry) {}
  bind(key: string, value: unknown): this {
    if (this.#ready) throw new ConfigurationError("runtime is READY; bindings are sealed")
    if (typeof key !== "string" || !key.trim()) throw new ConfigurationError("runtime binding key must be non-empty")
    if (value === undefined || value === null) throw new ConfigurationError(`runtime binding ${key} must provide a value`)
    if (this.#ports.has(key)) throw new ConfigurationError(`duplicate runtime binding ${key}`)
    this.#ports.set(key, value); return this
  }
  /**
   * Becomes READY when every required port is bound and every readiness requirement is in `satisfiedReadiness`. A plan that declares
   * a datasource also requires `framework-schema-version:<datasource key>` for each datasource, which only {@link readyAfterStartupChecks} can satisfy; passing that key
   * here throws.
   */
  ready(satisfiedReadiness: ReadonlySet<string> = new Set()): void {
    assertNoClaimedFrameworkSchemaVersion(satisfiedReadiness)
    this.#becomeReady(satisfiedReadiness)
  }
  /**
   * Runs `startupChecks` in order, then becomes READY with each passed check's key added to `satisfiedReadiness`. This is how a plan
   * that declares a datasource satisfies `framework-schema-version`: pass the adapter's check for each datasource, for example
   * `createPgFrameworkSchemaCheck(pool, { datasourceKey: "primary" })`. A failing check rejects with its error and the runtime stays SEALED.
   */
  async readyAfterStartupChecks(options: { readonly satisfiedReadiness?: ReadonlySet<string>; readonly startupChecks?: readonly FrameworkStartupCheck[] } = {}): Promise<void> {
    const claimed = options.satisfiedReadiness ?? new Set<string>()
    assertNoClaimedFrameworkSchemaVersion(claimed)
    const passed = new Set(await runFrameworkStartupChecks(options.startupChecks ?? []))
    // The legacy aggregate key can only mean the one datasource of a plan that declares exactly one.
    if (passed.has(FRAMEWORK_SCHEMA_VERSION_CHECK_KEY) && this.plan.datasources.size === 1) passed.add(frameworkSchemaCheckKey([...this.plan.datasources.keys()][0]!))
    this.#becomeReady(new Set([...claimed, ...passed]))
  }
  #becomeReady(satisfiedReadiness: ReadonlySet<string>): void {
    for (const requirement of this.plan.runtimeBindings.requiredPorts) {
      if (!requirement.optional && !this.#ports.has(requirement.key)) throw new ConfigurationError(`missing runtime binding ${requirement.key}`)
    }
    assertFrameworkReady(this.plan, satisfiedReadiness)
    this.definitions.transition("SEALED", "READY"); this.#ready = true
  }
  get<T>(key: string): T {
    if (!this.#ready) throw new ConfigurationError("runtime is not READY")
    if (!this.#ports.has(key)) throw new ConfigurationError(`unknown runtime binding ${key}`)
    return this.#ports.get(key) as T
  }
}
