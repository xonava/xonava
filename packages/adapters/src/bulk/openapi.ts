import type { BulkDefinition } from "@xonava/core/bulk"

const uuid = { type: "string", format: "uuid" }
const object = (properties: Record<string, unknown>, required: string[] = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false })
const jsonBody = (schema: object) => ({ required: true, content: { "application/json": { schema } } })
const answer = (description: string, type = "application/json") => ({ description, content: { [type]: {} } })
const errors = { "400": answer("Invalid request"), "401": answer("Unauthenticated"), "403": answer("Forbidden"), "404": answer("Not found") }
const idempotencyKey = { name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", maxLength: 200 } }
const query = (name: string, schema: object, required = true) => ({ name, in: "query", required, schema })

/**
 * OpenAPI path items of the bulk routes under `basePath`, to merge into the `paths` of a document. Mount the handlers at the
 * same paths.
 */
export function bulkOpenApiPaths(definition: BulkDefinition, basePath: string): Record<string, Record<string, unknown>> {
  const tags = [definition.entity.name]
  const op = (id: string, success: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ operationId: `${definition.moduleKey}.bulk.${id}`, tags, ...extra, responses: { ...success, ...errors } })
  const jobId = [query("jobId", uuid)]
  const format = { type: "string", enum: ["csv", "ndjson"] }
  return {
    ...(definition.import ? {
      [`${basePath}/uploads`]: { post: op("upload", { "201": answer("Upload stored") }, { parameters: [query("format", format), query("delimiter", { type: "string" }, false), query("formulaGuard", { type: "boolean" }, false)], requestBody: { required: true, content: { "text/csv": {}, "application/x-ndjson": {} } } }) },
      [`${basePath}/imports/validate`]: { post: op("validate", { "200": answer("Dry run result") }, { requestBody: jsonBody(object({ uploadId: uuid })) }) },
      [`${basePath}/imports`]: {
        post: op("start", { "202": answer("Import job started") }, { parameters: [idempotencyKey], requestBody: jsonBody(object({ uploadId: uuid })) }),
        get: op("status", { "200": answer("Import status") }, { parameters: jobId }),
      },
      [`${basePath}/imports/cancel`]: { post: op("cancel", { "200": answer("Cancel result") }, { requestBody: jsonBody(object({ jobId: uuid })) }) },
      [`${basePath}/imports/report`]: { get: op("report", { "200": answer("Refused rows", "application/x-ndjson") }, { parameters: jobId }) },
    } : {}),
    ...(definition.export ? {
      [`${basePath}/exports`]: {
        post: op("exportStart", { "202": answer("Export job started") }, { parameters: [idempotencyKey], requestBody: jsonBody(object({ format, delimiter: { type: "string" }, formulaGuard: { type: "boolean" }, query: { type: "string" } }, ["format"])) }),
        get: op("exportStatus", { "200": answer("Export status and parts") }, { parameters: jobId }),
      },
      [`${basePath}/exports/cancel`]: { post: op("exportCancel", { "200": answer("Cancel result") }, { requestBody: jsonBody(object({ jobId: uuid })) }) },
      [`${basePath}/exports/download`]: { get: op("exportDownload", { "200": { description: "One part", content: { "text/csv": {}, "application/x-ndjson": {} } } }, { parameters: [...jobId, query("part", { type: "integer", minimum: 1 })] }) },
    } : {}),
  }
}
