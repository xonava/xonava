import { createBulkCleanupJob, createBulkExportJob, createBulkImportJob, defineBulk, type BulkDefinitionInput } from "@xonava/core/bulk"
import type { CompiledEntityDefinition } from "@xonava/core/entity"
import type { JobDefinition, JobProgressPort, JobStore } from "@xonava/core/execution"
import type { ObjectStore } from "@xonava/core/object-store"
import { CRUD, type CrudRuntime } from "../http/crud"
import { createBulkHttpHandlers } from "./handlers"
import { createBulkPorts, type BulkSessionSource } from "./target"

export { createBulkHttpHandlers, type BulkHandlerDeps } from "./handlers"
export { createBulkPorts, type BulkSession, type BulkSessionSource, type TrustedSession } from "./target"
export { bulkOpenApiPaths } from "./openapi"

const DEFAULT_JOB_TIMEOUT_MS = 60 * 60 * 1000

export interface BulkRuntime extends BulkSessionSource {
  readonly objects: ObjectStore
  readonly jobs: Pick<JobStore, "getById" | "getByIdempotencyKey" | "getByCorrelationId" | "enqueue" | "cancel">
  readonly progress: JobProgressPort
  readonly pageSize?: number
  readonly timeoutMs?: number
  readonly maxAttempts?: number
  readonly reportError?: Parameters<typeof createBulkPorts>[0]["reportError"]
}

/**
 * Bulk import and export of one entity: the job definitions to register with the dispatcher, and the HTTP handlers. `runtime` is
 * the same object `CRUD()` takes for this entity, so a row and a page are decided exactly as an API request.
 */
export function createBulk<TRow extends Record<string, unknown>>(
  compiled: CompiledEntityDefinition<TRow, any, any, any, any, any, any>,
  runtime: CrudRuntime,
  input: BulkDefinitionInput,
  bulk: BulkRuntime,
) {
  // The same startup checks as the API routes of the entity.
  CRUD(compiled, runtime)
  const definition = defineBulk(compiled, input)
  const ports = createBulkPorts({ compiled, definition, runtime, sessions: bulk, ...(bulk.reportError === undefined ? {} : { reportError: bulk.reportError }), ...(bulk.pageSize === undefined ? {} : { pageSize: bulk.pageSize }) })
  const shared = {
    definition,
    objects: bulk.objects,
    jobs: bulk.jobs,
    progress: bulk.progress,
    scope: runtime.scope.scope === "tenant" ? "tenant" as const : "platform" as const,
    ...(bulk.timeoutMs === undefined ? {} : { timeoutMs: bulk.timeoutMs }),
    ...(bulk.maxAttempts === undefined ? {} : { maxAttempts: bulk.maxAttempts }),
  }
  const jobs: JobDefinition<any>[] = [
    ...(definition.import ? [createBulkImportJob({ ...shared, target: ports.target })] : []),
    ...(definition.export ? [createBulkExportJob({ ...shared, source: ports.source })] : []),
    createBulkCleanupJob(shared),
  ]
  return {
    definition,
    ports,
    jobs,
    handlers: createBulkHttpHandlers({ definition, runtime, ports, objects: bulk.objects, jobs: bulk.jobs, progress: bulk.progress, jobTimeoutMs: bulk.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS }),
  }
}
