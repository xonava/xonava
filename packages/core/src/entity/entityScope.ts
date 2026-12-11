import { ForbiddenError } from "../domain/errors.js"
import type { ExecutionScope } from "../domain/executionScope.js"
import { Predicate, type PredicateNode } from "../domain/predicate.js"

export type EntityScopeDefinition<TRow = Record<string, unknown>> =
  | { readonly kind: "tenant"; readonly field?: keyof TRow & string }
  | { readonly kind: "application"; readonly field: keyof TRow & string }
  | { readonly kind: "platform"; readonly acknowledged: true; readonly scopeFilter?: PredicateNode }
  | { readonly kind: "system"; readonly acknowledged: true; readonly scopeFilter?: PredicateNode }

export interface CompiledEntityScope {
  readonly kind: EntityScopeDefinition["kind"]
  readonly field?: string
  readonly structuralFilter?: PredicateNode
}

export function compileEntityScope<TRow>(scope: EntityScopeDefinition<TRow>, tenantField?: keyof TRow & string): CompiledEntityScope {
  if (scope.kind === "tenant") {
    const field = scope.field ?? tenantField
    return Object.freeze({ kind: "tenant", ...(field ? { field } : {}) })
  }
  if (scope.kind === "application") return Object.freeze({ kind: "application", field: scope.field })
  return Object.freeze({ kind: scope.kind, ...(scope.scopeFilter ? { structuralFilter: scope.scopeFilter } : {}) })
}

/**
 * The structural row filter every read of an entity carries, derived from the trusted execution scope: the tenant or
 * application column, a platform or system scope filter, and the entity's active-row filter. It is the single
 * implementation behind the HTTP CRUD handlers and included relations, so a related entity is scoped exactly as a
 * direct read of it. An application-scoped entity outside an application scope, and a tenant-scoped entity outside a
 * tenant scope, are refused instead of spanning every partition.
 */
export function structuralScopeFor(
  entity: { readonly tenantField?: string; readonly activeRowFilter?: PredicateNode },
  scope: ExecutionScope,
  entityScope: EntityScopeDefinition | undefined,
): PredicateNode | undefined {
  if (entityScope?.kind === "application" && scope.kind !== "application") throw new ForbiddenError("This operation requires an application scope")
  // A tenant entity reached outside a tenant scope would get no structural filter and span every tenant.
  if (entityScope?.kind === "tenant" && scope.kind !== "tenant") throw new ForbiddenError("This operation requires a tenant scope")
  let filter: PredicateNode | undefined =
    entityScope?.kind === "tenant" && scope.kind === "tenant" && (entityScope.field ?? entity.tenantField)
      ? Predicate.eq((entityScope.field ?? entity.tenantField)!, scope.tenantId)
      : entityScope?.kind === "application" && scope.kind === "application"
        ? Predicate.eq(entityScope.field, scope.applicationKey)
        : undefined
  if ((entityScope?.kind === "platform" || entityScope?.kind === "system") && entityScope.scopeFilter)
    filter = filter ? Predicate.and(filter, entityScope.scopeFilter) : entityScope.scopeFilter
  if (entity.activeRowFilter) filter = filter ? Predicate.and(filter, entity.activeRowFilter) : entity.activeRowFilter
  return filter
}
