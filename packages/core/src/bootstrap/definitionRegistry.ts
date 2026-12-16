import { ConfigurationError } from "../domain/errors.js"
import { DEFINITION_KINDS, type FrameworkDefinition } from "./definition.js"
import { definitionId } from "./dependencyGraph.js"
import { cloneAndFreezeDefinition } from "../kernel/definitionIntegrity.js"

export type RegistryState = "OPEN" | "NORMALIZING" | "RESOLVING" | "COMPILING" | "SEALED" | "READY"

export class FrameworkDefinitionRegistry {
  #state: RegistryState = "OPEN"
  readonly #definitions = new Map<string, FrameworkDefinition>()
  get state(): RegistryState { return this.#state }
  register<T extends FrameworkDefinition>(definition: T): T {
    if (this.#state !== "OPEN") throw new ConfigurationError(`Definition registration refused: the registry is ${this.#state} and only accepts definitions while it is OPEN. Fix: register every definition before the runtime is compiled and sealed.`)
    if (!DEFINITION_KINDS.includes(definition.kind) || !definition.key.trim() || definition.key !== definition.key.trim() || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(definition.key) || !Number.isSafeInteger(definition.definitionVersion) || definition.definitionVersion < 1) {
      throw new ConfigurationError("Definition registration refused: a definition needs a non-empty key and a positive integer definitionVersion to be identified. Fix: set both on the definition.")
    }
    const id = definitionId(definition)
    if (this.#definitions.has(id)) throw new ConfigurationError(`Definition ${id} is registered twice, so the runtime could not tell them apart. Fix: register each definition key and version once, or raise definitionVersion for a changed definition.`)
    this.#definitions.set(id, cloneAndFreezeDefinition(definition, true))
    return definition
  }
  transition(expected: RegistryState, next: RegistryState): void {
    if (this.#state !== expected) throw new ConfigurationError(`Registry transition refused: it expected state ${expected} but the registry is ${this.#state}. Fix: run bootstrap phases in order (normalize, resolve, compile, seal, ready) and only once.`)
    const legal: Readonly<Record<RegistryState, RegistryState | null>> = { OPEN: "NORMALIZING", NORMALIZING: "RESOLVING", RESOLVING: "COMPILING", COMPILING: "SEALED", SEALED: "READY", READY: null }
    if (legal[expected] !== next) throw new ConfigurationError(`Registry transition ${expected} -> ${next} is not allowed, because phases only advance one step. Fix: run bootstrap phases in order.`)
    this.#state = next
  }
  /** Returns a registry whose compilation failed to OPEN so definitions can be corrected and compiled again. */
  reopenAfterFailedCompilation(): void {
    if (this.#state === "NORMALIZING" || this.#state === "RESOLVING" || this.#state === "COMPILING") this.#state = "OPEN"
  }
  snapshot(): readonly FrameworkDefinition[] {
    return Object.freeze([...this.#definitions.values()])
  }
}
