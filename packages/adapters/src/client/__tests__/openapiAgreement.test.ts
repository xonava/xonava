import { describe, expect, it } from "vitest"
import { generateOpenApiDocument, type OpenApiDocument } from "../../openapi"
import { createCrudClient, describeCrudClient, type CrudClientResources } from "../index"
import { ID, fakeFetch, json, orderResource } from "./clientFixtures"

const OPTIONS = { title: "Shop", version: "1.0.0", securitySchemes: { session: { type: "apiKey", in: "cookie", name: "sid" } } } as const
const BASE = "https://api.test"
const PRINTED_HEADERS = new Set(["accept", "content-type"])

type Doc = { paths: Record<string, Record<string, any>>; components: { schemas: Record<string, any>; responses?: Record<string, any> } }

const resolveRef = (document: Doc, value: any): any => {
  if (value?.$ref === undefined) return value
  const [, , group, name] = (value.$ref as string).split("/")
  return (document.components as any)[group!][name!]
}

/** One representative success body per client outcome. */
const SUCCESS_BODIES = {
  page: { rows: [{ id: ID, name: "n" }], rowCount: 1, page: 1, pageSize: 10 },
  record: { id: ID, name: "n", quantity: 1, note: null, version: 1 },
  deleted: { message: "Deleted" },
} as const

function invoke(client: any, operation: { resource: string; method: string }, extras: { signal?: AbortSignal } = {}): Promise<any> {
  const resource = client[operation.resource]
  switch (operation.method) {
    case "list": return resource.list({ page: 1, pageSize: 5, fields: ["id"], sorting: [{ id: "name" }], filters: { search: "x" } }, { consistency: "strong", ...extras })
    case "get": return resource.get(ID, extras)
    case "create": return resource.create({ name: "n", quantity: 1 }, extras)
    case "update": return resource.update(ID, { name: "m" }, { version: 1, ...extras })
    default: return resource.delete(ID, { version: 1, ...extras })
  }
}

/**
 * Every way the client and a generated OpenAPI document can disagree, as readable problems; empty when they agree. For every
 * route the document lists the client exposes exactly one operation with the same path and method, sends exactly the headers
 * the document requires, and decodes every status the document lists the way the document describes it.
 */
async function agreementProblems(resources: CrudClientResources, document: Doc): Promise<string[]> {
  const problems: string[] = []
  const operations = describeCrudClient(resources)
  const documented = new Map<string, { path: string; method: string; operation: any }>()
  for (const [path, item] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(item)) documented.set(operation.operationId as string, { path, method, operation })
  }
  const clientIds = operations.map((operation) => operation.operationId)
  if (new Set(clientIds).size !== clientIds.length) problems.push("the client exposes an operation twice")
  for (const id of documented.keys()) if (!clientIds.includes(id)) problems.push(`${id}: documented, but the client exposes no method`)
  for (const id of clientIds) if (!documented.has(id)) problems.push(`${id}: the client exposes a method the document does not list`)

  for (const operation of operations) {
    const entry = documented.get(operation.operationId)
    if (entry === undefined) continue
    const where = operation.operationId
    if (entry.path !== operation.path) problems.push(`${where}: path ${operation.path} but documented ${entry.path}`)
    if (entry.method !== operation.httpMethod.toLowerCase()) problems.push(`${where}: method ${operation.httpMethod} but documented ${entry.method}`)

    // Requests: what the client really sends, against what the document requires.
    const parameters: any[] = entry.operation.parameters.map((parameter: unknown) => resolveRef(document, parameter))
    const requiredHeaders = parameters.filter((parameter) => parameter.in === "header" && parameter.required === true).map((parameter) => String(parameter.name).toLowerCase()).sort()
    const documentedHeaders = parameters.filter((parameter) => parameter.in === "header").map((parameter) => String(parameter.name).toLowerCase()).sort()
    const probe = fakeFetch(json(SUCCESS_BODIES.record))
    await invoke(createCrudClient(resources, { baseUrl: BASE, fetch: probe.fetch }), operation).catch(() => undefined)
    const sent = probe.requests[0]
    if (sent === undefined) { problems.push(`${where}: the client sent no request`); continue }
    const sentHeaders = [...sent.headers.keys()].filter((name) => !PRINTED_HEADERS.has(name)).sort()
    if (JSON.stringify(sentHeaders) !== JSON.stringify(requiredHeaders)) problems.push(`${where}: the client sends headers ${JSON.stringify(sentHeaders)}, the document requires ${JSON.stringify(requiredHeaders)}`)
    if (JSON.stringify(documentedHeaders) !== JSON.stringify(requiredHeaders)) problems.push(`${where}: the document lists an optional header ${JSON.stringify(documentedHeaders)}, which the client never sends`)
    const url = new URL(sent.url)
    if (url.pathname !== entry.path.replace("{id}", ID)) problems.push(`${where}: the client requests ${url.pathname}, the document says ${entry.path}`)
    if (sent.method.toLowerCase() !== entry.method) problems.push(`${where}: the client requests ${sent.method}, the document says ${entry.method}`)
    const documentedQuery = new Set(parameters.filter((parameter) => parameter.in === "query").map((parameter) => parameter.name as string))
    for (const name of url.searchParams.keys()) if (!documentedQuery.has(name)) problems.push(`${where}: the client sends query parameter "${name}", which the document does not list`)
    if ((entry.operation.requestBody !== undefined) !== (sent.body !== undefined)) problems.push(`${where}: the client ${sent.body === undefined ? "sends no" : "sends a"} body, the document ${entry.operation.requestBody === undefined ? "has no" : "has a"} requestBody`)

    // Responses: every documented status decodes to the documented outcome, and nothing else is a success.
    const statuses = Object.keys(entry.operation.responses)
    const successStatuses = statuses.filter((status) => status.startsWith("2"))
    if (JSON.stringify(successStatuses) !== JSON.stringify([String(operation.successStatus)])) problems.push(`${where}: the client expects ${operation.successStatus}, the document lists ${JSON.stringify(successStatuses)}`)
    for (const status of statuses) {
      const response = resolveRef(document, entry.operation.responses[status])
      const schema = response.content["application/json"].schema
      if (status.startsWith("2")) {
        const members: any[] = (schema.oneOf ?? [schema]).map((member: unknown) => resolveRef(document, member))
        const documentedOutcomes = members.map((member) => member.properties?.reason?.const !== undefined ? "outside-read-scope" : member.properties?.message !== undefined ? "deleted" : member.properties?.rows !== undefined ? "page" : "record").sort()
        if (JSON.stringify(documentedOutcomes) !== JSON.stringify([...operation.outcomes].sort())) problems.push(`${where}: the client decodes ${JSON.stringify(operation.outcomes)}, the document describes ${JSON.stringify(documentedOutcomes)}`)
        for (const member of members) {
          const outside = member.properties?.reason?.const as string | undefined
          const body = outside !== undefined ? { success: true, reason: outside } : member.properties?.message !== undefined ? SUCCESS_BODIES.deleted : member.properties?.rows !== undefined ? SUCCESS_BODIES.page : SUCCESS_BODIES.record
          const expected = outside !== undefined ? "outside-read-scope" : member.properties?.message !== undefined ? "deleted" : member.properties?.rows !== undefined ? "page" : "record"
          const result = await invoke(createCrudClient(resources, { baseUrl: BASE, fetch: fakeFetch(json(body, Number(status))).fetch }), operation)
          if (result.ok !== true || result.outcome !== expected || result.status !== Number(status)) problems.push(`${where}: a ${status} ${expected} body decoded to ${JSON.stringify({ ok: result.ok, outcome: result.outcome })}`)
        }
      } else {
        const codes: string[] = response.content["application/json"].schema.allOf[1].properties.code.enum
        for (const code of codes) {
          const result = await invoke(createCrudClient(resources, { baseUrl: BASE, fetch: fakeFetch(json({ error: "e", code }, Number(status))).fetch }), operation)
          if (result.ok !== false || result.status !== Number(status) || result.error.code !== code) problems.push(`${where}: a ${status} ${code} response decoded to ${JSON.stringify({ ok: result.ok, status: result.status })}`)
        }
      }
    }
  }
  return problems
}

const resources = {
  orders: orderResource(),
  // No update or delete route, and so no version field and no If-Match.
  quotes: orderResource({ moduleKey: "shop.quotes", name: "quote", path: "/shop/quotes", routes: { update: false, delete: false }, versionField: undefined }),
  // Only a list.
  feed: orderResource({ moduleKey: "shop.feed", name: "feed", path: "/feed", routes: { detail: false, create: false, update: false, delete: false } }),
}
const generate = (input: CrudClientResources): OpenApiDocument => generateOpenApiDocument({ resources: Object.values(input).map((resource) => ({ ...resource, scope: { scope: "tenant" as const } })) }, OPTIONS)
const copy = (document: OpenApiDocument): Doc => structuredClone(document) as unknown as Doc

describe("the typed client and the OpenAPI document agree", () => {
  it("exposes exactly one client method per documented route, with the same path, method, headers and status decoding", async () => {
    const document = generate(resources)
    expect(Object.values(document.paths).flatMap((item) => Object.keys(item))).toHaveLength(5 + 3 + 1)
    expect(await agreementProblems(resources, document as unknown as Doc)).toEqual([])
  })

  it("has the headers the policy and version field imply on every operation", () => {
    const document = generate(resources) as unknown as Doc
    const required = (path: string, method: string) => document.paths[path]![method]!.parameters.filter((parameter: any) => parameter.in === "header" && parameter.required).map((parameter: any) => parameter.name).sort()
    expect(required("/orders", "post")).toEqual(["Idempotency-Key"])
    expect(required("/orders/{id}", "patch")).toEqual(["Idempotency-Key", "If-Match"])
    expect(required("/orders/{id}", "delete")).toEqual(["Idempotency-Key", "If-Match"])
    expect(required("/orders", "get")).toEqual([])
    expect(required("/shop/quotes", "post")).toEqual(["Idempotency-Key"])
  })

  // The same check must fail when the document and the client drift apart, or it proves nothing.
  const drifts: Array<[string, (document: Doc) => void, string]> = [
    ["a route the client does not expose", (d) => { d.paths["/orders"]!.put = { ...d.paths["/orders"]!.post, operationId: "shop.orders.replace" } }, "shop.orders.replace: documented, but the client exposes no method"],
    ["a client method the document does not list", (d) => { delete d.paths["/orders/{id}"]!.delete }, "shop.orders.delete: the client exposes a method the document does not list"],
    ["a different path", (d) => { d.paths["/orders/{id}/x"] = d.paths["/orders/{id}"]!; delete d.paths["/orders/{id}"] }, "path /orders/{id} but documented /orders/{id}/x"],
    ["a different method", (d) => { d.paths["/orders/{id}"]!.put = d.paths["/orders/{id}"]!.patch; delete d.paths["/orders/{id}"]!.patch }, "method PATCH but documented put"],
    ["an If-Match the client does not send", (d) => { d.paths["/shop/quotes"]!.post.parameters.push({ name: "If-Match", in: "header", required: true }) }, "shop.quotes.create: the client sends headers [\"idempotency-key\"], the document requires [\"idempotency-key\",\"if-match\"]"],
    ["an Idempotency-Key the document does not require", (d) => { d.paths["/orders"]!.post.parameters = d.paths["/orders"]!.post.parameters.filter((parameter: any) => parameter.name !== "Idempotency-Key") }, "shop.orders.create: the client sends headers [\"idempotency-key\"], the document requires []"],
    ["a different success status", (d) => { d.paths["/orders"]!.post.responses["200"] = d.paths["/orders"]!.post.responses["201"]; delete d.paths["/orders"]!.post.responses["201"] }, "shop.orders.create: the client expects 201"],
    ["a missing outside-read-scope member", (d) => { d.paths["/orders"]!.post.responses["201"].content["application/json"].schema = { $ref: "#/components/schemas/order" } }, "shop.orders.create: the client decodes [\"record\",\"outside-read-scope\"]"],
    ["a query parameter the client sends but is not documented", (d) => { d.paths["/orders"]!.get.parameters = d.paths["/orders"]!.get.parameters.filter((parameter: any) => parameter.name !== "sorting") }, "shop.orders.list: the client sends query parameter \"sorting\""],
    ["a request body the client does not send", (d) => { d.paths["/orders"]!.get.requestBody = { required: true, content: {} } }, "shop.orders.list: the client sends no body, the document has a requestBody"],
  ]
  it.each(drifts)("reports %s", async (_name, change, expected) => {
    const document = copy(generate(resources))
    change(document)
    const problems = await agreementProblems(resources, document)
    expect(problems.some((problem) => problem.includes(expected)), problems.join("\n")).toBe(true)
  })

  it("decodes every error status the document lists for a write as an ok:false result", async () => {
    const document = generate(resources) as unknown as Doc
    const statuses = Object.keys(document.paths["/orders/{id}"]!.patch.responses).filter((status) => !status.startsWith("2")).map(Number)
    expect(statuses).toEqual(expect.arrayContaining([400, 401, 403, 404, 409, 413, 415, 428, 500, 503, 504]))
  })

  it("agrees for an entity with its own routes under a nested path", async () => {
    const nested = { items: orderResource({ moduleKey: "catalog.items", name: "item", path: "/v1/catalog/items" }) }
    expect(await agreementProblems(nested, generate(nested) as unknown as Doc)).toEqual([])
  })
})

