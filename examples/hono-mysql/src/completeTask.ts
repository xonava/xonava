// --8<-- operation
import { defineMutation } from "@xonava/adapters/http"
import { contractSchema as s, defineRouteContract } from "@xonava/adapters/openapi"
import { ConflictError, NotFoundError } from "@xonava/core/domain"
import type { OperationDefinition } from "@xonava/core/operation"
import { updateCommand } from "@xonava/core/persistence"
import { createUnrestrictedMutationPlan } from "@xonava/core/security"
import { MODULE_KEY, taskEntity, type Task } from "./task.js"

/** The route: what it takes and what it answers. The API document and the typed client are made from it. */
export const completeTaskContract = defineRouteContract({
  operationId: "completeTask",
  method: "POST",
  path: "/tasks/{id}/complete",
  params: { id: s.uuid() },
  body: s.object({}),
  output: s.object({ id: s.uuid(), tenantId: s.string(), ownerId: s.string(), title: s.string(), done: s.boolean(), version: s.integer() }),
  // Completing twice is harmless, so the route takes no Idempotency-Key.
  idempotency: "forbidden",
  errors: { 404: ["NOT_FOUND"], 409: ["CONFLICT"] },
})

const operation: OperationDefinition<{ existing: Task }, Task> = {
  key: `${MODULE_KEY}.complete`,
  kind: "mutation",
  idempotency: { mode: "forbidden" },
  // One atomic batch: a transaction on PostgreSQL, a single D1 batch on Cloudflare.
  atomicity: { kind: "atomic-batch" },
  commands: "semantic",
  authorization: {
    async authorize({ operation: { request, enforceAbac }, input: { existing } }) {
      if (!request || !enforceAbac) return { allowed: false, reason: "The caller's policies are needed" }
      // The member must hold `complete` on THIS row, before and after the change. Refuses a task the member does not own.
      enforceAbac.enforce("complete", existing, ["done"])
      enforceAbac.enforce("complete", { ...existing, done: true }, ["done"])
      // The decision is made above, row by row, so the plan only limits the written fields.
      return {
        allowed: true,
        plan: createUnrestrictedMutationPlan({ identity: request.identity, scope: request.scope, writableFields: new Set(["done"]) }),
      }
    },
  },
  prepare({ input: { existing } }) {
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
}

export const completeTask = defineMutation({
  contract: completeTaskContract,
  moduleKey: MODULE_KEY,
  action: "complete",
  skipCapabilityCheck: true,
  // Reads through the caller's tenant: another tenant's task is simply not found.
  async loadExisting({ input, persistence }) {
    const task = await persistence.repository<Task>(taskEntity).findById(input.params.id)
    if (!task) throw new NotFoundError("Task not found")
    return task
  },
  toInput: ({ existing }) => ({ existing: existing! }),
  operation,
})
// --8<-- end
