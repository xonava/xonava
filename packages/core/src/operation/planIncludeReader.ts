import { assertIdentityAllowsAction } from "../domain/principalRestriction"
import { ConfigurationError, ForbiddenError, TenantScopeViolationError } from "../domain/errors"
import { Predicate, type PredicateNode } from "../domain/predicate"
import { structuralScopeFor } from "../entity/entityScope"
import type { AuthorizedIncludeReader, IncludeReadEntry } from "../entity/includeExecutor"
import type { RelationTargetDefinition } from "../entity/relations"
import { isTenantScopedPersistenceProvider, type EntityDescriptor, type PersistenceProvider, type ReadRepository } from "../persistence/provider"
import { applyAuthorizationPlanToResult, createPlanConstrainedPersistenceProvider, type MaskingOptions } from "./authorizationPlanEnforcement"
import { isAuthorizedExecutionPlan, type AuthorizedExecutionPlan } from "../security/authorizedExecutionPlan"

/**
 * An include reader for the operation framework. The caller supplies, per target entity, the read plan its own
 * authorization issued; the reader reads the target through `createPlanConstrainedPersistenceProvider` (the plan's
 * row predicate is pushed down and re-checked on every returned row) and projects every row with
 * `applyAuthorizationPlanToResult` (readable fields and masks). The tenant or application scope of the target comes
 * from the plan's execution scope through `structuralScopeFor`, the same function the HTTP CRUD handlers use.
 */
export function createPlanIncludeReader(args: {
  /** The request's persistence. For a tenant scope it must be the tenant-scoped provider. */
  readonly persistence: PersistenceProvider
  /** Resolves the target's own read plan, or throws (normally `ForbiddenError`) when the caller may not read it. */
  readonly planFor: (target: RelationTargetDefinition) => AuthorizedExecutionPlan | Promise<AuthorizedExecutionPlan>
  readonly masking?: MaskingOptions
}): AuthorizedIncludeReader {
  const plans = new Map<RelationTargetDefinition, AuthorizedExecutionPlan>()
  const planOf = (target: RelationTargetDefinition): AuthorizedExecutionPlan => {
    const plan = plans.get(target)
    if (!plan) throw new ConfigurationError(`Include target "${target.entity.name}" was read before it was authorized, which would skip its plan. Fix: authorize every include target before reading it.`)
    return plan
  }
  return {
    authorize: async (target) => {
      const plan = await args.planFor(target)
      // A structurally similar object is not a plan: only plans issued by createAuthorizedExecutionPlan carry authority.
      if (!isAuthorizedExecutionPlan(plan)) throw new ConfigurationError(`Include target "${target.entity.name}" refused: its authorization returned no framework authorization plan. Fix: return a plan issued by the framework from the target authorizer.`)
      assertIdentityAllowsAction(plan.identity, target.moduleKey, "read")
      if (plan.operationKind !== "read") throw new ForbiddenError(`Include target "${target.entity.name}" requires a read authorization plan.`)
      if (plan.scope.kind === "tenant") {
        if (!isTenantScopedPersistenceProvider(args.persistence) || args.persistence.tenantId !== plan.scope.tenantId) {
          throw new TenantScopeViolationError(`Include target "${target.entity.name}" refused: its plan scope does not match the request persistence, so rows of another scope could be read. Fix: authorize the target with the same tenant scope as the request.`)
        }
      } else if (isTenantScopedPersistenceProvider(args.persistence)) {
        throw new TenantScopeViolationError(`Include target "${target.entity.name}" refused: its plan scope does not match the request persistence, so rows of another scope could be read. Fix: authorize the target with the same tenant scope as the request.`)
      }
      plans.set(target, plan)
    },
    readPage: async ({ node, keys, page, pageSize, io }) => {
      const target = node.target
      const plan = planOf(target)
      const entity = target.entity as EntityDescriptor<Record<string, unknown>>
      const structural = structuralScopeFor(entity, plan.scope, target.entityScope)
      const membership: PredicateNode = Predicate.in(node.targetKey, keys as never)
      const filter = structural ? Predicate.and(structural, membership) : membership
      const constrained = createPlanConstrainedPersistenceProvider(args.persistence, plan)
      const repository = constrained.repository(entity as never) as unknown as ReadRepository<Record<string, unknown>>
      const primaryKey = entity.primaryKey ?? "id"
      const result = await repository.findMany({ filter, sort: [{ field: primaryKey, direction: "asc" }], pagination: { kind: "offset", page, pageSize } }, io)
      const projected = applyAuthorizationPlanToResult(plan, result.rows, args.masking) as readonly Record<string, unknown>[]
      const entries: IncludeReadEntry[] = result.rows.map((row, index) => ({ key: row[node.targetKey], row: projected[index]! }))
      return { entries, pageSize: result.pageSize }
    },
  }
}
