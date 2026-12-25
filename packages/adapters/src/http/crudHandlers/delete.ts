/* eslint-disable @typescript-eslint/require-await */
import type { OperationDefinition, MutationOperationContext, PreparationOperationContext, AuthorizationOperationContext } from "@xonava/core/operation"
import {
  ConfigurationError,
  ConflictError,
  NotFoundError,
  OptimisticConcurrencyError,
  PreconditionRequiredError,
  Predicate,
  projectResponseRecord,
  type PredicateNode,
} from "@xonava/core/domain"
import { deleteCommand, updateCommand } from "@xonava/core/persistence"
import type { EntityVersion } from "@xonava/core/serialization"
import { createFrameworkWriteHandler } from "../createFrameworkWriteHandler"
import { frameworkJson } from "../handleFrameworkCoreError"
import type { CrudShared, DeleteOperationInput, SelectableRow } from "./types"
import { assertEntityVersion } from "@xonava/core/serialization"
import { internalRepositoryForDescriptor } from "../../repository/dynamicRepository"
import { parseIfMatchVersion } from "./update"
import {
  auditEmit,
  buildStructuralScope,
  loadExistingRecord,
  storedRecordId,
  allowCrudMutation,
  semanticEntityRef,
  resolveOperationRequestContext,
  toAuditObject,
  toCrudContext,
  toCrudPostCommitContext,
  resolveActionScopeForContext,
} from "./shared"
import { registerDurableAudit } from "./durableAudit"

export function createDeleteHandler<
  TRow extends SelectableRow,
  A,
  B,
  L extends SelectableRow,
  D extends SelectableRow,
>(shared: CrudShared<TRow, A, B, L, D>) {
  const { options, entity } = shared
  const auditActive = auditEmit(options, "delete")
  const definition: OperationDefinition<
    DeleteOperationInput<TRow>,
    { success: true }
  > = {
    key: `${options.moduleKey}.delete`,
    kind: "mutation",
    idempotency: { mode: "required" },
    atomicity: { kind: "standard", mode: "required" },
    ...(options.crud?.delete?.beforeDelete
      ? {
          before: async ({ operation, input }: { operation: PreparationOperationContext; input: DeleteOperationInput<TRow> }) => {
            const session = resolveOperationRequestContext(operation)
              await options.crud!.delete!.beforeDelete!({
              existing: input.existing,
              context: toCrudContext(session, operation),
            })
          },
        }
      : {}),
    execute: async ({ operation, input }: { operation: MutationOperationContext; input: DeleteOperationInput<TRow> }) => {
      const session = resolveOperationRequestContext(operation)
      const filter = Predicate.eq(entity.primaryKey ?? "id", input.id)
      const structural = buildStructuralScope(
        entity,
        session,
        options.entityScope
      )
      const actionScope = await resolveActionScopeForContext(options, session, "delete")
      const repo = internalRepositoryForDescriptor(operation.persistence, entity)
      if (entity.deleteStrategy === "forbidden") throw new ConfigurationError(`Delete refused: entity ${entity.name} is append-only, so rows are never removed. Fix: use another lifecycle, or disable the delete route.`)
      let deleteFilter = structural && actionScope
        ? Predicate.and(filter, structural, actionScope)
        : structural ? Predicate.and(filter, structural) : actionScope ? Predicate.and(filter, actionScope) : filter
      const versionField = options.optimisticConcurrency?.versionField ?? entity.versionField
      const current = repo.findOneWhere
        ? await repo.findOneWhere(deleteFilter)
        : (await repo.findMany({ filter: deleteFilter, pagination: { kind: "offset", page: 1, pageSize: 1 } })).rows[0] ?? null
      if (!current) throw new NotFoundError(`${entity.name} not found`)
      if (operation.enforceAbac)
        operation.enforceAbac.enforce("delete", toAuditObject(current))
      if (versionField) {
        if (input.expectedVersion === undefined) throw new PreconditionRequiredError("If-Match")
        assertEntityVersion(input.expectedVersion)
        deleteFilter = Predicate.and(deleteFilter, Predicate.eq(versionField, input.expectedVersion))
      }
      const mutationOptions = versionField ? { optimisticConcurrency: { expectedVersion: input.expectedVersion! } } : undefined
      const affected = entity.deleteStrategy === "occ-soft"
        ? await (async () => {
            if (!entity.deletedAtField || !repo.updateOneWhereReturning) throw new ConfigurationError(`Soft delete for ${entity.name} requires a deletedAt field and updateOneWhereReturning support`)
            return (await repo.updateOneWhereReturning(deleteFilter, { [entity.deletedAtField]: new Date().toISOString() } as Partial<TRow>, mutationOptions as never)) ? 1 : 0
          })()
        : await (async () => {
            if (!repo.deleteWhere) throw new ConfigurationError(`Secure delete for ${entity.name} requires deleteWhere support`)
            try {
              return (await repo.deleteWhere(deleteFilter, mutationOptions)).deletedCount
            } catch (error) {
              // The version is part of the filter, so a stale version matches no row; the record was read above, so report it as a version conflict.
              if (versionField && error instanceof NotFoundError) throw new OptimisticConcurrencyError(`${entity.name} version mismatch`)
              throw error
            }
          })()
      if (affected === 0) {
        if (versionField && input.expectedVersion !== undefined) throw new ConflictError("This record was modified by another user. Please reload and try again.")
        throw new NotFoundError(`${entity.name} not found`)
      }
      return { success: true as const }
    },
    atomicBatch: {
      // Semantic commands: the unrestricted plan from `allowCrudMutation` constrains them to the entity's fields.
      commands: "semantic",
      prepare: async ({ operation, input }) => {
        const session = resolveOperationRequestContext(operation)
        const structural = buildStructuralScope(entity, session, options.entityScope)
        const actionScope = await resolveActionScopeForContext(options, session, "delete")
        // The row is selected by id; everything else is the condition the database re-checks with the write.
        let condition: PredicateNode | undefined = structural
        if (actionScope) condition = condition ? Predicate.and(condition, actionScope) : actionScope
        const versionField = options.optimisticConcurrency?.versionField ?? entity.versionField
        let expectedVersion: EntityVersion | undefined
        if (versionField) {
          if (input.expectedVersion === undefined) throw new PreconditionRequiredError("If-Match")
          assertEntityVersion(input.expectedVersion)
          const versionMatch = Predicate.eq(versionField, input.expectedVersion)
          condition = condition ? Predicate.and(condition, versionMatch) : versionMatch
          // The adapter fences on the entity's own version column, and only when the entity declares one.
          if (entity.versionField === versionField) expectedVersion = input.expectedVersion
        }
        const ref = semanticEntityRef(entity)
        return {
          commands: [entity.deleteStrategy === "occ-soft"
            ? updateCommand({ entity: ref, id: input.id, values: { [entity.deletedAtField!]: new Date().toISOString() }, ...(condition !== undefined ? { condition } : {}), ...(expectedVersion !== undefined ? { expectedVersion } : {}) })
            : deleteCommand({ entity: ref, id: input.id, ...(condition !== undefined ? { condition } : {}), ...(expectedVersion !== undefined ? { expectedVersion } : {}) })],
          // MUTATION INTENT, NOT DB-real post-state: the result is the
          // deterministic command-state projection of what the batch is about to
          // delete. No post-commit read is attempted inside audit; the projection
          // must stay stable across idempotent retries.
          result: { success: true as const },
          verify: ({ commandResults }) => {
            const result = commandResults[0] as { meta?: { changes?: number }; changes?: number; affectedRows?: number } | undefined
            const changes = result?.meta?.changes ?? result?.changes ?? result?.affectedRows
            if (changes === undefined) throw new ConfigurationError("Atomic delete did not return affected-row metadata, so the write cannot be confirmed. Fix: make the adapter report affected rows for atomic deletes.")
            if (changes !== 1) {
              if (versionField && input.expectedVersion !== undefined) throw new ConflictError("This record was modified by another user. Please reload and try again.")
              throw new NotFoundError(`${entity.name} not found`)
            }
          },
        }
      },
    },
    ...(options.crud?.delete?.afterCommit
      ? {
          afterCommit: async ({ operation, input }) => {
            const session = resolveOperationRequestContext(operation)
            await options.crud!.delete!.afterCommit!({
              existing: input.existing,
              operation,
              context: toCrudPostCommitContext(session, operation),
            })
          },
        }
      : {}),
    authorization: {
      authorize: async ({ operation, input }: { operation: AuthorizationOperationContext; input: DeleteOperationInput<TRow> }) => {
        if (operation.enforceAbac)
          operation.enforceAbac.enforce("delete", toAuditObject(input.existing))
        return allowCrudMutation(operation, entity)
      },
    },
    ...(auditActive
      ? {
          audit: {
            action: `${options.audit?.resource ?? entity.name}.deleted`,
            resourceType: options.audit?.resource ?? entity.name,
            ...(options.audit?.fieldClassification ? { fieldClassification: options.audit.fieldClassification } : {}),
            ...(options.audit?.valueLimits ? { valueLimits: options.audit.valueLimits } : {}),
            ...(options.audit?.required !== undefined ? { required: options.audit.required } : {}),
            ...(options.audit?.auditGuarantee !== undefined ? { auditGuarantee: options.audit.auditGuarantee } : {}),
            ...(options.audit?.link !== undefined ? { link: options.audit.link } : {}),
            ...(options.audit?.requiredStateSemantics !== undefined ? { requiredStateSemantics: options.audit.requiredStateSemantics } : {}),
            ...(options.audit?.resolveReason ? { resolveReason: options.audit.resolveReason } : {}),
            ...(options.audit?.reasonRequired !== undefined ? { reasonRequired: options.audit.reasonRequired } : {}),
            resolveResourceId: ({ input }) => input.id,
            ...(options.audit?.includeValues === true
              ? {
                  extractOldValue: ({
                    input,
                  }: {
                    input: DeleteOperationInput<TRow>
                  }) => projectResponseRecord({ entity, record: input.existing }),
                }
              : {}),
          },
        }
      : {}),
  }
  registerDurableAudit(definition, entity.name, options.audit?.fallbackAuditGuarantee)
  return createFrameworkWriteHandler({
    adapterDeps: shared.deps,
    requestNormalization: options.requestNormalization,
    scope: options.scope,
    moduleKey: options.moduleKey,
    action: "delete",
    ...shared.writeCapabilityConfig,
    resolveResourceIdentity: ({ input }) => ({ entity: options.moduleKey, id: storedRecordId(entity, input) }),
    recoverCommittedResponse: async (): Promise<{ success: true } | null> => ({ success: true }),
    validation: { params: shared.idParamsSchema },
    ...(options.rateLimit?.delete
       ? { rateLimit: { config: options.rateLimit.delete, consistency: options.rateLimit.delete.consistency, ...(options.rateLimit.delete.failureMode !== undefined ? { failureMode: options.rateLimit.delete.failureMode } : {}) } }
      : {}),
    getCacheAdapter: options.getCacheAdapter,
    ...(options.getRateLimitStore ? { getRateLimitStore: options.getRateLimitStore } : {}),
    runtimeCapabilities: shared.writeRuntimeCapabilities,
    ...(auditActive && options.auditSinkFactory
      ? { auditSinkFactory: options.auditSinkFactory }
      : {}),
    ...(options.outboxSinkFactory ? { outboxSinkFactory: options.outboxSinkFactory } : {}),
    createPersistence: options.createPersistence,
    definition,
    resolveExistingRecord: async ({ validated, context }) => {
      const id = (validated.validatedParams as { id: string }).id
       const existing = await loadExistingRecord(
         options,
         id,
         context,
         await resolveActionScopeForContext(options, context, "delete")
       )
      if (!existing) throw new NotFoundError(`${entity.name} not found`)
      return existing
    },
     resolveInput: async ({ request, validated, existing }) => {
       const versionField = options.optimisticConcurrency?.versionField ?? entity.versionField
       if (!versionField) return { id: (validated.validatedParams as { id: string }).id, existing: existing as TRow }
       // If-Match is the ONLY concurrency transport for delete; a body version
       // field is never treated as the expected version.
       const ifMatch = request.headers.get("if-match")
       const expectedVersion = parseIfMatchVersion(ifMatch)
       if (expectedVersion === undefined && ifMatch !== null && ifMatch.trim() !== "") throw new ConflictError("Version is required for this delete")
       if (expectedVersion !== undefined && (!Number.isInteger(expectedVersion) || expectedVersion < 0)) throw new ConflictError("Version must be a non-negative integer")
       return { id: (validated.validatedParams as { id: string }).id, existing: existing as TRow, ...(expectedVersion !== undefined ? { expectedVersion } : {}) }
     },
    ...(shared.invalidateTags ? { invalidateTags: shared.invalidateTags } : {}),
    ...(shared.writeLive ? { live: shared.writeLive } : {}),
    toResponse: () => frameworkJson({ message: "Deleted" }),
  })
}
