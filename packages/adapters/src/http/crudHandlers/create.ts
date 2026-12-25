/* eslint-disable @typescript-eslint/require-await */
import { uuidv7 } from "uuidv7"
import type { AtomicBatchPreparationContext, OperationDefinition, MutationOperationContext, PreparationOperationContext, AuthorizationOperationContext } from "@xonava/core/operation"
import { assertEntityVersion, type EntityVersion } from "@xonava/core/serialization"
import { internalRepositoryForDescriptor } from "../../repository/dynamicRepository"
import {
  ConfigurationError,
  projectResponseRecord,
  type RequestContext,
} from "@xonava/core/domain"
import { insertCommand } from "@xonava/core/persistence"
import { createFrameworkWriteHandler } from "../createFrameworkWriteHandler"
import { frameworkJson } from "../handleFrameworkCoreError"
import { loadCommittedRecord, readCommittedRecord } from "../committedRecord"
import type { CrudShared, CreateOperationInput, MutationResult, SelectableRow } from "./types"
import {
  auditEmit,
  assertProtectedCreateFields,
  buildScopedCreateRecord,
  allowCrudMutation,
  definedValues,
  semanticEntityRef,
  resolveOperationRequestContext,
  toAuditObject,
  toCrudContext,
  toCrudPostCommitContext,
  enforceFinalWrite,
  withScopedPersistence,
} from "./shared"
import { registerDurableAudit } from "./durableAudit"

export function createCreateHandler<
  TRow extends SelectableRow,
  A,
  B,
  L extends SelectableRow,
  D extends SelectableRow,
>(shared: CrudShared<TRow, A, B, L, D>) {
  const { options, entity } = shared
  const auditActive = auditEmit(options, "create")
  // The authorization stage sees the request body; transformInput may then
  // add or rename fields. The FINAL record must pass the same protected-field
  // and ABAC create checks before it is written, on every execution path.
  const enforceTransformedCreate = async (
    operation: MutationOperationContext | AtomicBatchPreparationContext,
    input: CreateOperationInput<A>,
    session: RequestContext,
  ): Promise<void> => {
    assertProtectedCreateFields(entity, input.body as object)
    await enforceFinalWrite({
      options,
      operation,
      context: session,
      action: "create",
      record: toAuditObject(buildScopedCreateRecord(entity, input, toAuditObject(input.body as object), session, options.entityScope)),
      changedFields: Object.keys(input.body as object),
    })
  }
  const definition: OperationDefinition<CreateOperationInput<A>, MutationResult<TRow>> = {
    key: `${options.moduleKey}.create`,
    kind: "mutation",
    idempotency: { mode: "required" },
    atomicity: { kind: "standard", mode: "required" },
    ...(options.crud?.create?.transformInput
      ? {
          before: async ({ operation, input }: { operation: PreparationOperationContext; input: CreateOperationInput<A> }) => {
            const session = resolveOperationRequestContext(operation)
              const body = await options.crud!.create!.transformInput!({
              input: input.body,
              context: toCrudContext(session, operation),
            })
            assertProtectedCreateFields(entity, (body ?? input.body) as object)
            return body
              ? { ...input, body, originalBody: input.originalBody }
              : input
          },
        }
      : {}),
    execute: async ({ operation, input }: { operation: MutationOperationContext; input: CreateOperationInput<A> }) => {
      const session = resolveOperationRequestContext(operation)
      await enforceTransformedCreate(operation, input, session)
       const record = await internalRepositoryForDescriptor(operation.persistence, entity).insert(
          buildScopedCreateRecord(
            entity,
            input,
            toAuditObject(input.body as object),
            session,
            options.entityScope
           ),
         )
       // Read the row back through the transaction that wrote it: any other
       // connection cannot see the uncommitted insert (PostgreSQL, MySQL).
       const committedVersion = entity.versionField ? record[entity.versionField] : undefined
       if (committedVersion !== undefined) assertEntityVersion(committedVersion)
       const committedRead = await loadCommittedRecord({
         entity,
         moduleKey: options.moduleKey,
         context: session,
         persistence: operation.persistence,
         adapterDeps: options.adapterDeps,
         ...(options.entityScope !== undefined ? { entityScope: options.entityScope } : {}),
         id: input.id,
         written: record,
         ...(committedVersion !== undefined ? { committedVersion: committedVersion as EntityVersion } : {}),
       })
       return { record, committedRead, hookPersistence: operation.persistence }
     },
    atomicBatch: {
      // Semantic commands: the unrestricted plan from `allowCrudMutation` constrains them to the entity's fields.
      commands: "semantic",
      prepare: async ({ operation, input }) => {
        const session = resolveOperationRequestContext(operation)
        await enforceTransformedCreate(operation, input, session)
        const values = buildScopedCreateRecord(entity, input, toAuditObject(input.body as object), session, options.entityScope)
        return {
        commands: [insertCommand({ entity: semanticEntityRef(entity), values: definedValues(values) })],
        result: {
          record: { ...values } as unknown as TRow,
        },
        }
      },
    },
    after: async ({ operation, input, result }) => {
      const session = resolveOperationRequestContext(operation)
      if (!("record" in result)) throw new ConfigurationError("Mutation result record is unavailable, so the response cannot be built. Fix: make the persistence adapter return the written record.")
         const readablePersistence = withScopedPersistence(session, options.createPersistence(session))
         // Initial response: the row read inside the writing transaction. The
         // atomic-batch path has no such read; its batch is already applied when
         // `after` runs, so a fresh read sees it.
         const loaded = result.committedRead ?? await (async () => {
           const committedVersion = entity.versionField ? result.record[entity.versionField] : undefined
           if (committedVersion !== undefined) assertEntityVersion(committedVersion)
           return loadCommittedRecord({
             entity,
             moduleKey: options.moduleKey,
             context: session,
             persistence: options.createPersistence(session),
             adapterDeps: options.adapterDeps,
             ...(options.entityScope !== undefined ? { entityScope: options.entityScope } : {}),
             id: input.id,
             ...(committedVersion !== undefined ? { committedVersion: committedVersion as EntityVersion } : {}),
           })
         })()
      if (loaded.kind !== "record")
         return {
           success: true,
           reason: "CREATED_OUTSIDE_READ_SCOPE",
         }
        const { overrides, record: projectedReadable } = loaded

        const hookResult = options.crud?.create?.projectCommittedResult
           ? await options.crud.create.projectCommittedResult({
          input: input.body,
          originalInput: input.originalBody,
           result: projectedReadable,
             context: toCrudContext(session, operation, result.hookPersistence ?? readablePersistence),
        })
        : undefined

        const candidate = hookResult ?? projectedReadable
       return { record: projectResponseRecord({
        entity,
         record: candidate,
        ...(overrides ? { overrides } : {}),
      }) }
    },
    ...(options.crud?.create?.afterCommit
      ? {
          afterCommit: async ({ operation, input, result }) => {
            const session = resolveOperationRequestContext(operation)
            await options.crud!.create!.afterCommit!({
              input: input.body,
              // A committed mutation outside the read scope has no readable
              // record; the after-commit hook receives the durable identity so
              // it still runs instead of failing on an unavailable record.
              result: "record" in result ? result.record : { [entity.primaryKey ?? "id"]: input.id } as TRow,
              operation,
              context: toCrudPostCommitContext(session, operation),
            })
          },
        }
      : {}),
    authorization: {
      authorize: async ({ operation, input }: { operation: AuthorizationOperationContext; input: CreateOperationInput<A> }) => {
        const context = operation.request
        if (operation.enforceAbac && context)
          operation.enforceAbac.enforce(
            "create",
            toAuditObject(
              buildScopedCreateRecord(
                entity,
                input,
                toAuditObject(input.body as object),
                context,
                options.entityScope
              )
            ),
            Object.keys(input.body as object)
          )
        return allowCrudMutation(operation, entity)
      },
    },
    ...(auditActive
      ? {
          audit: {
            action: `${options.audit?.resource ?? entity.name}.created`,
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
                   extractNewValue: ({ result }: { result: MutationResult<TRow> }) =>
                     projectResponseRecord({ entity, record: "record" in result ? result.record : {} }),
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
    action: "create",
    ...shared.writeCapabilityConfig,
    ...(options.validation?.createBody
      ? { validation: { body: options.validation.createBody } }
      : {}),
    resolveResourceIdentity: ({ input }) => ({
      entity: options.moduleKey,
      id: input.id,
      ...(entity.versionField ? { version: 1 } : {}),
    }),
    recoverCommittedResponse: async ({ resource, context }) => {
      const committed = await readCommittedRecord({
        entity,
        moduleKey: options.moduleKey,
        context,
        persistence: options.createPersistence(context),
        adapterDeps: options.adapterDeps,
        ...(options.entityScope !== undefined ? { entityScope: options.entityScope } : {}),
        id: resource.id,
        ...(resource.version !== undefined ? { committedVersion: resource.version } : {}),
      })
      return committed.kind === "record" ? { record: committed.record } : null
    },
    ...(options.rateLimit?.create
       ? { rateLimit: { config: options.rateLimit.create, consistency: options.rateLimit.create.consistency, ...(options.rateLimit.create.failureMode !== undefined ? { failureMode: options.rateLimit.create.failureMode } : {}) } }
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
    resolveInput: async ({ validated }) => {
      const body = validated.validatedBody as A
      assertProtectedCreateFields(entity, body as object)
      return { body, originalBody: body, id: uuidv7() }
    },
    ...(shared.invalidateTags ? { invalidateTags: shared.invalidateTags } : {}),
    ...(shared.writeLive ? { live: shared.writeLive } : {}),
     toResponse: (result) => frameworkJson("record" in result ? result.record : result, { status: 201 }),
  })
}
