import type { BulkDefinition } from "@xonava/core/bulk"
import { createBulkRouteContracts } from "../openapi/bulkRoutes"
import { compileContractSchema } from "../openapi/contractSchema"
import type { RouteContract } from "../openapi/routeContract"

const answer = (description: string, type = "application/json") => ({ description, content: { [type]: {} } })
const errors = { "400": answer("Invalid request"), "401": answer("Unauthenticated"), "403": answer("Forbidden"), "404": answer("Not found") }
const query = (name: string, schema: object, required = true) => ({ name, in: "query", required, schema })

/**
 * OpenAPI path items of the bulk routes under `basePath`, to merge into the `paths` of a document. Mount the handlers at the
 * same paths. The JSON routes are those of `createBulkRouteContracts`; the raw-byte routes are described here.
 */
export function bulkOpenApiPaths(definition: BulkDefinition, basePath: string): Record<string, Record<string, unknown>> {
  const tags = [definition.entity.name]
  const operationId = (name: string) => `${definition.moduleKey}.bulk.${name}`
  const raw = (name: string, success: Record<string, unknown>, extra: Record<string, unknown>) => ({ operationId: operationId(name), tags, ...extra, responses: { ...success, ...errors } })
  const contracts = createBulkRouteContracts({ basePath, moduleKey: definition.moduleKey, tag: definition.entity.name })
  const schema = (contract: RouteContract, value: Parameters<typeof compileContractSchema>[0]) => compileContractSchema(value, contract.operationId)
  const json = (contract: RouteContract) => {
    const parameters = [
      ...Object.entries(contract.query).map(([name, value]) => query(name, schema(contract, value), !value.isOptional)),
      ...(contract.idempotency === "required" ? [{ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", maxLength: 200 } }] : []),
    ]
    return raw(contract.operationId.slice(operationId("").length), { [contract.successStatus]: { description: contract.summary, content: { "application/json": { schema: schema(contract, contract.output) } } } }, {
      summary: contract.summary,
      ...(parameters.length === 0 ? {} : { parameters }),
      ...(contract.body === undefined ? {} : { requestBody: { required: true, content: { "application/json": { schema: schema(contract, contract.body) } } } }),
    })
  }
  const jobId = [query("jobId", { type: "string", format: "uuid" })]
  const paths: Record<string, Record<string, unknown>> = {}
  const add = (path: string, method: string, operation: object) => { paths[path] = { ...paths[path], [method]: operation } }
  const addJson = (...list: readonly RouteContract[]) => { for (const contract of list) add(contract.path, contract.method.toLowerCase(), json(contract)) }
  if (definition.import) {
    add(`${basePath}/uploads`, "post", raw("upload", { "201": answer("Upload stored") }, { parameters: [query("format", { type: "string", enum: ["csv", "ndjson"] }), query("delimiter", { type: "string" }, false), query("formulaGuard", { type: "boolean" }, false)], requestBody: { required: true, content: { "text/csv": {}, "application/x-ndjson": {} } } }))
    addJson(contracts.validate, contracts.start, contracts.status, contracts.cancel)
    add(`${basePath}/imports/report`, "get", raw("report", { "200": answer("Refused rows", "application/x-ndjson") }, { parameters: jobId }))
  }
  if (definition.export) {
    addJson(contracts.exportStart, contracts.exportStatus, contracts.exportCancel)
    add(`${basePath}/exports/download`, "get", raw("exportDownload", { "200": { description: "One part", content: { "text/csv": {}, "application/x-ndjson": {} } } }, { parameters: [...jobId, query("part", { type: "integer", minimum: 1 })] }))
  }
  return paths
}
