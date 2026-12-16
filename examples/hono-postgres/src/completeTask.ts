// --8<-- operation
import { z } from "zod"
import { createFrameworkWriteHandler } from "@xonava/adapters/http"
import type { FrameworkAdapterDeps, FrameworkRequestNormalization } from "@xonava/adapters/server"
import { ConflictError, createAbacAuthorizer, ForbiddenError, NotFoundError, type RequestContext } from "@xonava/core/domain"
import { createOperation, type OperationAuthorizationPort } from "@xonava/core/operation"
import { createTenantScopedPersistenceProvider, updateCommand, type PersistenceProvider } from "@xonava/core/persistence"
import { createUnrestrictedMutationPlan } from "@xonava/core/security"
import { MODULE_KEY, taskEntity, type Task } from "./task.js"

export interface CompleteTaskInput {
  /** The task as the member sees it: loaded through their tenant-scoped persistence before the operation starts. */
  existing: Task
}

// The member must hold the `complete` action on THIS row (the ownership policy), and may write the `done` field only.
function authorizeCompletion(deps: FrameworkAdapterDeps): OperationAuthorizationPort<CompleteTaskInput> {
  return {
    async authorize({ operation, input }) {
      const request = operation.request
      if (request?.scope.kind !== "tenant") return { allowed: false, reason: "A tenant-scoped session is required" }
      const bundle = await deps.resolveAbacBundle({ moduleKey: MODULE_KEY, context: request })
      if (!bundle) throw new ForbiddenError("ABAC authorization bundle unavailable")
      // Throws ForbiddenError for a task the member does not own, and for a policy that does not grant `complete`.
      createAbacAuthorizer(bundle).assertWrite({
        action: "complete",
        existing: input.existing,
        record: { ...input.existing, done: true },
        changedFields: ["done"],
      })
      // The decision is made above, row by row, so the plan constrains nothing else: it only limits the written fields.
      return {
        allowed: true,
        plan: createUnrestrictedMutationPlan({ identity: request.identity, scope: request.scope, writableFields: new Set(["done"]) }),
      }
    },
  }
}

export function createCompleteTask(deps: FrameworkAdapterDeps) {
  return createOperation<CompleteTaskInput, Task>({
    key: `${MODULE_KEY}.complete`,
    kind: "mutation",
    // Completing twice is harmless, so the operation takes no Idempotency-Key.
    idempotency: { mode: "forbidden" },
    // One atomic batch: a transaction on PostgreSQL, a single D1 batch on Cloudflare.
    atomicity: { kind: "atomic-batch" },
    commands: "semantic",
    authorization: authorizeCompletion(deps),
    prepare({ input }) {
      const { existing } = input
      return {
        commands: [
          updateCommand({
            entity: { name: taskEntity.name, primaryKey: "id", versionField: "version", tenantField: "tenantId", fields: Object.keys(taskEntity.fields) },
            id: existing.id,
            values: { done: true },
            // The write applies only to the version that was read; a concurrent change makes the whole batch fail.
            expectedVersion: existing.version,
          }),
        ],
        result: { ...existing, done: true, version: existing.version + 1 },
        verify({ commandResults }) {
          const [updated] = commandResults as [{ affectedRows?: number; meta?: { changes?: number } } | undefined]
          if ((updated?.affectedRows ?? updated?.meta?.changes) !== 1) throw new ConflictError("This task was changed by someone else. Reload and try again.")
        },
      }
    },
  })
}

export function createCompleteTaskHandler(args: {
  adapterDeps: FrameworkAdapterDeps
  requestNormalization: FrameworkRequestNormalization
  createPersistence: (context: RequestContext) => PersistenceProvider
}) {
  return createFrameworkWriteHandler({
    adapterDeps: args.adapterDeps,
    requestNormalization: args.requestNormalization,
    scope: { scope: "tenant" },
    moduleKey: MODULE_KEY,
    action: "complete",
    skipCapabilityCheck: true,
    runtimeCapabilities: { deferredExecution: false, cache: false },
    createPersistence: args.createPersistence,
    validation: {
      params: z.object({ id: z.string().uuid() }).strict(),
      body: z.object({}).strict(),
    },
    definition: createCompleteTask(args.adapterDeps).definition,
    // Another tenant's task is simply not found: the persistence is scoped to the session's tenant.
    resolveExistingRecord: async ({ validated, context }) => {
      if (context.scope.kind !== "tenant") throw new ForbiddenError("A tenant-scoped session is required")
      const persistence = createTenantScopedPersistenceProvider(args.createPersistence(context), context.scope.tenantId)
      const task = await persistence.repository<Task>(taskEntity).findById((validated.validatedParams as { id: string }).id)
      if (!task) throw new NotFoundError("Task not found")
      return task
    },
    resolveInput: async ({ existing }) => {
      if (!existing) throw new NotFoundError("Task not found")
      return { existing }
    },
  })
}
// --8<-- end
