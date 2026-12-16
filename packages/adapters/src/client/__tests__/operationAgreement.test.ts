import { describe, expect, it } from "vitest"
import { generateOpenApiDocument } from "../../openapi"
import type { OpenApiDocument } from "../../openapi"
import { archive, assignWarehouse, health, warehouseOptions, WAREHOUSE_ID } from "../../openapi/__tests__/contractFixtures"
import { OPTIONS } from "../../openapi/__tests__/openapiFixtures"
import { createOperationClient } from "../index"
import { fakeFetch, json } from "./clientFixtures"

const BASE = "https://api.test"
const ID = "00000000-0000-4000-8000-000000000001"
type Doc = { paths: Record<string, Record<string, any>>; components: { schemas: Record<string, any>; responses?: Record<string, any> } }
const resolveRef = (document: Doc, value: any): any => (value?.$ref === undefined ? value : (document.components as any)[value.$ref.split("/")[2]][value.$ref.split("/")[3]])

const contracts = { assign: assignWarehouse, options: warehouseOptions, health, archive }
/** A valid call and a success body for each contract. */
const calls: Record<keyof typeof contracts, { input: unknown; options?: unknown; success: unknown }> = {
  assign: { input: { params: { id: ID }, body: { warehouseId: WAREHOUSE_ID } }, options: { version: 1 }, success: { id: ID, warehouseId: WAREHOUSE_ID, version: 2 } },
  options: { input: { query: { limit: 5, q: "n" } }, success: { items: [], truncated: false } },
  health: { input: undefined, success: { status: "ok" } },
  archive: { input: { params: { id: ID } }, success: { archived: true } },
}
const invoke = (client: any, name: keyof typeof contracts): Promise<any> => {
  const { input, options } = calls[name]
  return input === undefined ? client[name]() : client[name](input, options)
}

/** Every way the operation client and a generated document can disagree, as readable problems. */
async function agreementProblems(document: Doc): Promise<string[]> {
  const problems: string[] = []
  const documented = new Map<string, { path: string; method: string; operation: any }>()
  for (const [path, item] of Object.entries(document.paths)) for (const [method, operation] of Object.entries(item)) documented.set(operation.operationId, { path, method, operation })
  for (const [name, contract] of Object.entries(contracts) as Array<[keyof typeof contracts, (typeof contracts)[keyof typeof contracts]]>) {
    const entry = documented.get(contract.operationId)
    if (entry === undefined) { problems.push(`${contract.operationId}: not documented`); continue }
    const where = contract.operationId
    const parameters: any[] = entry.operation.parameters.map((parameter: unknown) => resolveRef(document, parameter))
    const requiredHeaders = parameters.filter((parameter) => parameter.in === "header" && parameter.required === true).map((parameter) => String(parameter.name).toLowerCase()).sort()
    const documentedHeaders = parameters.filter((parameter) => parameter.in === "header").map((parameter) => String(parameter.name).toLowerCase()).sort()
    const probe = fakeFetch(json(calls[name].success, contract.successStatus))
    await invoke(createOperationClient(contracts, { baseUrl: BASE, fetch: probe.fetch }), name)
    const sent = probe.requests[0]
    if (sent === undefined) { problems.push(`${where}: the client sent no request`); continue }
    const sentHeaders = [...sent.headers.keys()].filter((header) => header !== "accept" && header !== "content-type").sort()
    if (JSON.stringify(sentHeaders) !== JSON.stringify(requiredHeaders)) problems.push(`${where}: the client sends headers ${JSON.stringify(sentHeaders)}, the document requires ${JSON.stringify(requiredHeaders)}`)
    if (JSON.stringify(documentedHeaders) !== JSON.stringify(requiredHeaders)) problems.push(`${where}: the document lists optional headers ${JSON.stringify(documentedHeaders)}`)
    const url = new URL(sent.url)
    const pathParameters = parameters.filter((parameter) => parameter.in === "path").map((parameter) => parameter.name as string)
    if (url.pathname !== pathParameters.reduce((path, name) => path.replace(`{${name}}`, ID), entry.path)) problems.push(`${where}: the client requests ${url.pathname}, the document says ${entry.path}`)
    if (sent.method.toLowerCase() !== entry.method) problems.push(`${where}: the client requests ${sent.method}, the document says ${entry.method}`)
    const queryParameters = parameters.filter((parameter) => parameter.in === "query")
    for (const name of url.searchParams.keys()) if (!queryParameters.some((parameter) => parameter.name === name)) problems.push(`${where}: the client sends query parameter "${name}", which the document does not list`)
    for (const parameter of queryParameters.filter((candidate) => candidate.required)) if (!url.searchParams.has(parameter.name)) problems.push(`${where}: the client omits the required query parameter "${parameter.name}"`)
    if ((entry.operation.requestBody !== undefined) !== (sent.body !== undefined)) problems.push(`${where}: the client ${sent.body === undefined ? "sends no" : "sends a"} body, the document ${entry.operation.requestBody === undefined ? "has no" : "has a"} requestBody`)

    const statuses = Object.keys(entry.operation.responses)
    const successStatuses = statuses.filter((status) => status.startsWith("2"))
    if (JSON.stringify(successStatuses) !== JSON.stringify([String(contract.successStatus)])) problems.push(`${where}: the client expects ${contract.successStatus}, the document lists ${JSON.stringify(successStatuses)}`)
    for (const status of statuses) {
      const response = resolveRef(document, entry.operation.responses[status])
      if (status.startsWith("2")) {
        const result = await invoke(createOperationClient(contracts, { baseUrl: BASE, fetch: fakeFetch(json(calls[name].success, Number(status))).fetch }), name)
        if (result.ok !== true || result.status !== Number(status)) problems.push(`${where}: a ${status} success decoded to ${JSON.stringify({ ok: result.ok, status: result.status })}`)
        continue
      }
      for (const code of response.content["application/json"].schema.allOf[1].properties.code.enum as string[]) {
        const result = await invoke(createOperationClient(contracts, { baseUrl: BASE, fetch: fakeFetch(json({ error: "e", code }, Number(status))).fetch }), name)
        if (result.ok !== false || result.status !== Number(status) || result.error.code !== code) problems.push(`${where}: a ${status} ${code} response decoded to ${JSON.stringify({ ok: result.ok, status: result.status, code: result.error?.code })}`)
      }
      // Anything the document does not list under this status is not decoded as a known failure.
      const unlisted = await invoke(createOperationClient(contracts, { baseUrl: BASE, fetch: fakeFetch(json({ error: "e", code: "NOT_LISTED" }, Number(status))).fetch }), name)
      if (unlisted.error?.code !== "UNEXPECTED_RESPONSE") problems.push(`${where}: an unlisted ${status} code decoded to ${String(unlisted.error?.code)}`)
    }
    // A status the document does not list at all.
    const missing = ["400", "401", "403", "404", "409", "413", "415", "428", "429", "500", "503", "504", "422"].find((status) => !statuses.includes(status))
    if (missing !== undefined) {
      const result = await invoke(createOperationClient(contracts, { baseUrl: BASE, fetch: fakeFetch(json({ error: "e", code: "VALIDATION_ERROR" }, Number(missing))).fetch }), name)
      if (result.error?.code !== "UNEXPECTED_RESPONSE") problems.push(`${where}: the unlisted status ${missing} decoded to ${String(result.error?.code)}`)
    }
  }
  const clientIds = Object.values(contracts).map((contract) => contract.operationId)
  for (const id of documented.keys()) if (!clientIds.includes(id)) problems.push(`${id}: documented, but the client exposes no method`)
  return problems
}

const generate = (): OpenApiDocument => generateOpenApiDocument({ resources: [], operations: Object.values(contracts) }, OPTIONS)

describe("the operation client and the OpenAPI document agree", () => {
  it("send the same request and decode the same responses for every declared route", async () => {
    expect(await agreementProblems(generate() as unknown as Doc)).toEqual([])
  })

  // The same check must fail when the document and the client drift apart, or it proves nothing.
  const drifts: Array<[string, (document: Doc) => void, string]> = [
    ["a route the client does not expose", (d) => { d.paths["/extra"] = { get: { ...d.paths["/health"]!.get, operationId: "shop.extra" } } }, "shop.extra: documented, but the client exposes no method"],
    ["a different path", (d) => { d.paths["/health2"] = d.paths["/health"]!; delete d.paths["/health"] }, "the client requests /health, the document says /health2"],
    ["a different method", (d) => { d.paths["/health"]!.post = d.paths["/health"]!.get; delete d.paths["/health"]!.get }, "the client requests GET, the document says post"],
    ["a header the document no longer requires", (d) => { d.paths["/orders/{id}/assign-warehouse"]!.post.parameters = d.paths["/orders/{id}/assign-warehouse"]!.post.parameters.filter((p: any) => p.name !== "If-Match") }, "the client sends headers"],
    ["an optional header", (d) => { d.paths["/orders/{id}/assign-warehouse"]!.post.parameters.find((p: any) => p.name === "If-Match").required = false }, "the document lists optional headers"],
    ["a query parameter the client does not send", (d) => { d.paths["/orders/warehouse-options"]!.get.parameters = d.paths["/orders/warehouse-options"]!.get.parameters.filter((p: any) => p.name !== "q") }, 'the client sends query parameter "q"'],
    ["a body the client does not send", (d) => { d.paths["/orders/{id}/archive"]!.post.requestBody = { content: {} } }, "the client sends no body, the document has a requestBody"],
    ["another success status", (d) => { d.paths["/health"]!.get.responses["201"] = d.paths["/health"]!.get.responses["200"]; delete d.paths["/health"]!.get.responses["200"] }, "the client expects 200, the document lists"],
    ["another error code", (d) => { d.components.responses!.Error404_ORDER_NOT_FOUND.content["application/json"].schema.allOf[1].properties.code.enum = ["GONE"] }, "a 404 GONE response decoded"],
    ["an error code the contract does not list", (d) => { d.paths["/health"]!.get.responses["418"] = d.components.responses!.InternalServerError }, "a 418 INTERNAL_SERVER_ERROR response decoded"],
  ]
  it.each(drifts)("notices %s", async (_label, change, message) => {
    const document = structuredClone(generate()) as unknown as Doc
    change(document)
    const problems = await agreementProblems(document)
    expect(problems.some((problem) => problem.includes(message))).toBe(true)
  })
})
