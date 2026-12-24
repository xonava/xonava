import { contractSchema as s } from "./contractSchema"
import { defineRouteContract } from "./routeContract"

const uuid = s.uuid()
const count = s.integer({ minimum: 0 })
const jobStatus = s.enum(["pending", "running", "succeeded", "retrying", "failed", "dead_letter", "cancelled"])
const format = s.enum(["csv", "ndjson"])
const upload = s.object({ uploadId: uuid })
const job = s.object({ jobId: uuid })
const started = s.object({ jobId: uuid, status: jobStatus })
const cancelled = s.object({ jobId: uuid, cancelled: s.boolean() })

/**
 * The route contracts of the JSON routes of `createBulk().handlers`, for `createOperationClient` and `bulkOpenApiPaths`.
 * Mount the handlers at these paths. Upload, the error report and the part download carry raw bytes, so they have no contract.
 * An entity without `import` or `export` serves only the routes of the other one.
 */
export function createBulkRouteContracts(options: { readonly basePath: string; readonly moduleKey?: string; readonly tag?: string }) {
  const base = options.basePath
  const common = (name: string, summary: string) => ({ operationId: `${options.moduleKey ?? "entity"}.bulk.${name}`, summary, tags: [options.tag ?? "bulk"], errors: { 404: ["NOT_FOUND"], 409: ["CONFLICT"] } } as const)
  const post = (name: string, summary: string) => ({ ...common(name, summary), method: "POST" as const, idempotency: "forbidden" as const })
  const begin = (name: string, summary: string) => ({ ...common(name, summary), method: "POST" as const, idempotency: "required" as const, successStatus: 202 as const })
  const get = (name: string, summary: string) => ({ ...common(name, summary), method: "GET" as const, query: { jobId: uuid } })
  return Object.freeze({
    validate: defineRouteContract({
      ...post("validate", "Dry run of an uploaded file"), path: `${base}/imports/validate`, body: upload,
      output: s.object({ rows: count, created: count, updated: count, failed: count, errors: s.array(s.object({ row: count, code: s.string(), column: s.string().optional() })), errorsTruncated: s.boolean() }),
    }),
    start: defineRouteContract({ ...begin("start", "Start an import job"), path: `${base}/imports`, body: upload, output: started }),
    status: defineRouteContract({
      ...get("status", "Import status"), path: `${base}/imports`,
      output: s.object({ jobId: uuid, status: jobStatus, rows: count, totalRows: count.optional(), created: count, updated: count, failed: count, error: s.string().optional() }),
    }),
    cancel: defineRouteContract({ ...post("cancel", "Cancel an import job"), path: `${base}/imports/cancel`, body: job, output: cancelled }),
    exportStart: defineRouteContract({
      ...begin("exportStart", "Start an export job"), path: `${base}/exports`, output: started,
      body: s.object({ format, delimiter: s.string({ minLength: 1, maxLength: 1 }).optional(), formulaGuard: s.boolean().optional(), query: s.string({ maxLength: 64 * 1024 }).optional() }),
    }),
    exportStatus: defineRouteContract({
      ...get("exportStatus", "Export status and parts"), path: `${base}/exports`,
      output: s.object({ jobId: uuid, status: jobStatus, rows: count, expiresAt: s.datetime().optional(), parts: s.array(s.object({ part: s.integer({ minimum: 1 }), sha256: s.string(), rows: count, bytes: count })).optional(), error: s.string().optional() }),
    }),
    exportCancel: defineRouteContract({ ...post("exportCancel", "Cancel an export job"), path: `${base}/exports/cancel`, body: job, output: cancelled }),
  })
}
