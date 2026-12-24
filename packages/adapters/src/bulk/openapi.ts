import type { BulkDefinition } from "@xonava/core/bulk"
import { createBulkRouteContracts } from "../openapi/bulkRoutes"
import { compileContractSchema, isContentNode, type ContractSchemaLike } from "../openapi/contractSchema"
import { queryParameters, requestBodyObject, successResponseObject } from "../openapi/operationRoutes"
import type { RouteContract } from "../openapi/routeContract"

const answer = (description: string) => ({ description, content: { "application/json": {} } })
const errors = { "400": answer("Invalid request"), "401": answer("Unauthenticated"), "403": answer("Forbidden"), "404": answer("Not found") }

/**
 * OpenAPI path items of the bulk routes under `basePath`, to merge into the `paths` of a document. Mount the handlers at the
 * same paths. Every route is one of `createBulkRouteContracts`. For the full error responses, give those contracts to
 * `generateOpenApiDocument` as `operations` instead.
 */
export function bulkOpenApiPaths(definition: BulkDefinition, basePath: string): Record<string, Record<string, unknown>> {
  const contracts = createBulkRouteContracts({
    basePath,
    moduleKey: definition.moduleKey,
    tag: definition.entity.name,
    ...(definition.import ? { maxUploadBytes: definition.import.maxBytes } : {}),
  })
  const compile = (contract: RouteContract, value: ContractSchemaLike) => compileContractSchema(value, contract.operationId)
  const schemaOf = (contract: RouteContract, value: ContractSchemaLike | undefined) => value === undefined || isContentNode(value.node) ? undefined : compile(contract, value)
  const operation = (contract: RouteContract) => {
    const query = Object.fromEntries(Object.entries(contract.query).map(([name, value]) => [name, compile(contract, value)]))
    const parameters = [
      ...queryParameters(contract, query),
      ...(contract.idempotency === "required" ? [{ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", maxLength: 200 } }] : []),
    ]
    const requestBody = requestBodyObject(contract, schemaOf(contract, contract.body))
    return {
      operationId: contract.operationId,
      tags: [...contract.tags],
      summary: contract.summary,
      ...(parameters.length === 0 ? {} : { parameters }),
      ...(requestBody === undefined ? {} : { requestBody }),
      responses: { [contract.successStatus]: successResponseObject(contract, contract.summary!, schemaOf(contract, contract.output), {}), ...errors },
    }
  }
  const paths: Record<string, Record<string, unknown>> = {}
  const add = (...list: readonly RouteContract[]) => { for (const contract of list) paths[contract.path] = { ...paths[contract.path], [contract.method.toLowerCase()]: operation(contract) } }
  if (definition.import) add(contracts.upload, contracts.validate, contracts.start, contracts.status, contracts.cancel, contracts.report)
  if (definition.export) add(contracts.exportStart, contracts.exportStatus, contracts.exportCancel, contracts.exportDownload)
  return paths
}
