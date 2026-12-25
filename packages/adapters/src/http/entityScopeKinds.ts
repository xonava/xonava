import { ConfigurationError } from "@xonava/core/domain"
import { isCompiledEntityDefinition, type CompiledEntityDefinition } from "@xonava/core/entity"
import type { CompiledRouteBinding } from "@xonava/core/bootstrap"

export type AnyEntityDefinition = CompiledEntityDefinition<any, any, any, any, any, any, any>

/** Requires what `defineEntity()` returned. A copy or a cast could name a cache tag or a field rule the real entity does not have. */
export function assertEntityDefinition(where: string, value: unknown): asserts value is AnyEntityDefinition {
  if (!isCompiledEntityDefinition(value)) throw new ConfigurationError(`${where} must be an entity made by defineEntity(), because its cache tag and field rules are taken from it. Fix: pass the object that defineEntity() returned, not a copy.`)
}

/**
 * Requires a route to run in the scope its entity lives in. Cached answers are filed per scope, so a write and a read of one entity
 * find each other only when both run in that scope.
 */
export function assertSameScope(where: string, entity: AnyEntityDefinition, binding: CompiledRouteBinding): void {
  const plan = binding.scopeResolution
  const kinds: readonly string[] = plan.kind === "fixed" ? [plan.scope.kind] : plan.allowedTargetKinds
  const { kind } = entity.entityScope
  if (kinds.length === 0 || kinds.some((candidate) => candidate !== kind)) {
    throw new ConfigurationError(`${where} names the entity "${entity.entity.name}", which is ${kind}-scoped, but its route runs in a ${kinds.join(" or ")} scope, so a write there and a cached read here would never meet. Fix: bind the route to the ${kind} scope, or leave the entity out.`)
  }
}
