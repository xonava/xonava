import { ConfigurationError } from "../domain/errors.js"
import type { CompiledFrameworkPlan } from "./compiledPlan.js"
import type { FrameworkDefinitionRegistry } from "./definitionRegistry.js"
import { assertFrameworkReady, runFrameworkStartupChecks, type FrameworkStartupCheck } from "./readiness.js"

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
  ready(satisfiedReadiness: ReadonlySet<string> = new Set()): void {
    for (const requirement of this.plan.runtimeBindings.requiredPorts) {
      if (!requirement.optional && !this.#ports.has(requirement.key)) throw new ConfigurationError(`missing runtime binding ${requirement.key}`)
    }
    assertFrameworkReady(this.plan, satisfiedReadiness)
    this.definitions.transition("SEALED", "READY"); this.#ready = true
  }
  /**
   * Opt-in variant of {@link ready}: first runs `startupChecks` (none by default, so without them this is `ready(satisfiedReadiness)`),
   * then becomes READY with each passed check's key added to the satisfied readiness. A failing check rejects with its error and
   * the runtime stays SEALED.
   */
  async readyAfterStartupChecks(options: { readonly satisfiedReadiness?: ReadonlySet<string>; readonly startupChecks?: readonly FrameworkStartupCheck[] } = {}): Promise<void> {
    const passed = await runFrameworkStartupChecks(options.startupChecks ?? [])
    this.ready(new Set([...(options.satisfiedReadiness ?? []), ...passed]))
  }
  get<T>(key: string): T {
    if (!this.#ready) throw new ConfigurationError("runtime is not READY")
    if (!this.#ports.has(key)) throw new ConfigurationError(`unknown runtime binding ${key}`)
    return this.#ports.get(key) as T
  }
}
