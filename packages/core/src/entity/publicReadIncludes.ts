import { ConfigurationError } from "../domain/errors"
import { resolveIncludeAllowlist, type IncludeRoute } from "./includePlan"
import type { PublicReadRoute } from "./publicRead"
import type { IncludeBudget, RelationTargetDefinition } from "./relations"

const routeOf = (kind: string): PublicReadRoute => (kind === "one-to-many" ? "list" : "detail")

/**
 * A public route may include only entities that themselves declare a public read for the relation: a to-one relation reads like
 * a detail, a to-many like a list. Each included row is then authorized by that entity's own public policies and carries only
 * its own public fields, never more than a direct anonymous read of it. The key the relation joins on must be a public field
 * of the entity that holds it, otherwise the relation could not be attached. Refused at startup, not on a request: `CRUD()`
 * calls it when a list or detail route is bound public, and OpenAPI generation calls it for the same route.
 */
export function assertPublicReadIncludes(definition: RelationTargetDefinition, route: IncludeRoute, budget?: IncludeBudget): void {
  const name = definition.entity.name
  if (definition.publicRead?.[route] === undefined) {
    throw new ConfigurationError(`Entity "${name}" ${route} route is bound to a public route, but the entity declares no public ${route} read (publicRead.${route}); only a route whose entity declares an anonymous read policy, projection and query limits can be public. Fix: declare publicRead.${route} on the entity, or bind this route to a non-public exposure.`)
  }
  const steps = resolveIncludeAllowlist(definition, route, budget).steps
  for (const [path, step] of steps) {
    const needed = routeOf(step.kind)
    if (step.target.publicRead?.[needed] === undefined) {
      throw new ConfigurationError(`Entity "${name}" public ${route} route includes "${path}", which reads entity "${step.target.entity.name}"; that entity declares no public ${needed} read, so a public route cannot include it. Fix: declare publicRead.${needed} on "${step.target.entity.name}" or remove "${path}" from the includes.`)
    }
    const parent = path.includes(".") ? steps.get(path.slice(0, path.lastIndexOf(".")))! : undefined
    const owner = parent === undefined ? definition : parent.target
    const ownerRoute = parent === undefined ? route : routeOf(parent.kind)
    const ownerFields = owner.publicRead?.[ownerRoute]?.fields
    if (ownerFields === undefined || !ownerFields.includes(step.localKey)) {
      throw new ConfigurationError(`Entity "${owner.entity.name}" public ${ownerRoute} fields must list "${step.localKey}", the key of the included relation "${path}".`)
    }
  }
}
