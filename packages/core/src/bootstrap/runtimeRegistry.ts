import { ConfigurationError } from "../domain/errors.js"
import type { CompiledFrameworkPlan } from "./compiledPlan.js"
import type { FrameworkDefinitionRegistry } from "./definitionRegistry.js"
import { CERTIFIED_OPERATIONS_CHECK_KEY } from "./certifiedCapabilities.js"
import { assertFrameworkReady, isFrameworkIdempotencyScopesCheckKey, isFrameworkSchemaCheckKey, runFrameworkStartupChecks, type FrameworkStartupCheck } from "./readiness.js"

/** Rejects a caller-supplied readiness set that claims the framework schema version check without running it. */
function assertNoClaimedFrameworkSchemaVersion(satisfied: ReadonlySet<string>): void {
  if (satisfied.has(CERTIFIED_OPERATIONS_CHECK_KEY)) throw new ConfigurationError(`readiness ${CERTIFIED_OPERATIONS_CHECK_KEY} cannot be asserted by name: only a passed startup check satisfies it. Fix: pass createCertifiedOperationsStartupCheck to readyAfterStartupChecks.`)
  for (const key of satisfied) if (isFrameworkIdempotencyScopesCheckKey(key)) throw new ConfigurationError(`readiness ${key} cannot be asserted by name: only a passed startup check satisfies it. Fix: pass the adapter's legacy idempotency scope check to readyAfterStartupChecks.`)
  for (const key of satisfied) if (isFrameworkSchemaCheckKey(key)) throw new ConfigurationError(`readiness ${key} cannot be asserted by name: only a passed startup check satisfies it. Fix: pass the adapter's framework schema check to readyAfterStartupChecks.`)
}

export class FrameworkRuntimeRegistry {
  #ready = false
  readonly #ports = new Map<string, unknown>()
  constructor(readonly plan: CompiledFrameworkPlan, readonly definitions: FrameworkDefinitionRegistry) {}
  bind(key: string, value: unknown): this {
    if (this.#ready) throw new ConfigurationError("Runtime binding refused: the runtime is READY and its bindings are sealed. Fix: bind every port before calling ready.")
    if (typeof key !== "string" || !key.trim()) throw new ConfigurationError("Runtime binding key must be a non-empty string")
    if (value === undefined || value === null) throw new ConfigurationError(`Runtime binding ${key} must provide a value, not null or undefined`)
    if (this.#ports.has(key)) throw new ConfigurationError(`Runtime binding ${key} is bound twice. Fix: bind each port key once.`)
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
    const passed = await runFrameworkStartupChecks(options.startupChecks ?? [])
    this.#becomeReady(new Set([...claimed, ...passed]))
  }
  #becomeReady(satisfiedReadiness: ReadonlySet<string>): void {
    for (const requirement of this.plan.runtimeBindings.requiredPorts) {
      if (!requirement.optional && !this.#ports.has(requirement.key)) throw new ConfigurationError(`Runtime cannot become READY: required binding ${requirement.key} is missing. Fix: bind ${requirement.key} before calling ready, or mark the requirement optional.`)
    }
    assertFrameworkReady(this.plan, satisfiedReadiness)
    this.definitions.transition("SEALED", "READY"); this.#ready = true
  }
  get<T>(key: string): T {
    if (!this.#ready) throw new ConfigurationError("Runtime access refused: the runtime is not READY, so its bindings are not trusted yet. Fix: complete bootstrap (bind ports, then ready) before resolving a binding.")
    if (!this.#ports.has(key)) throw new ConfigurationError(`Runtime binding ${key} was requested but never bound. Fix: bind ${key} during bootstrap.`)
    return this.#ports.get(key) as T
  }
}
