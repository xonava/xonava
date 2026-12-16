import { describe, expect, it } from "vitest"
import { generateOpenApiDocument, type OpenApiDocument } from "../../adapters/src/openapi/index.js"
import { createOperationClient } from "../../adapters/src/client/index.js"
import { assertOpenApiMatchesHandlers, OpenApiMismatchError } from "../src/openapi/index.js"
import { buildCrudOpenApiApp, inMemoryCrudProvider } from "../integration/shared/crudOpenApi.js"
import { buildOperationsApp, contracts, renameItem, SESSION_HEADER, type OperationsVariant } from "../integration/shared/operationsOpenApi.js"

const SECURITY = { session: { type: "apiKey", in: "header", name: SESSION_HEADER } } as const
const ITEM = "00000000-0000-4000-8000-0000000000a1"

/** The document is generated from the contracts; the handlers are the variant under test. */
function setup(variant: OperationsVariant = {}) {
  const app = buildOperationsApp(variant)
  const document = generateOpenApiDocument({ resources: [], operations: Object.values(contracts) }, { title: "Items", version: "1", securitySchemes: SECURITY })
  const run = (changed: unknown = document, operations = app.fixtures) =>
    assertOpenApiMatchesHandlers({ resources: [] }, changed, { fetch: app.fetch, authenticatedHeaders: app.authenticatedHeaders, fixtures: {}, operations })
  return { app, document, run }
}
const problemsOf = async (promise: Promise<unknown>): Promise<string[]> => {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(OpenApiMismatchError)
  return (error as OpenApiMismatchError).problems as string[]
}
const has = (problems: string[], text: string): boolean => problems.some((problem) => problem.includes(text))

describe("declared routes against the real handlers", () => {
  it("passes for handlers that keep their contracts, provokes each documented status it can and reports the rest", async () => {
    const { run } = setup()
    const report = await run()
    const seen = (operationId: string) => new Set(report.observed.filter((entry) => entry.operationId === operationId).map((entry) => entry.status))
    expect(seen("ops.items.rename")).toEqual(new Set([200, 400, 401, 404, 409, 428]))
    expect(seen("ops.items.get")).toEqual(new Set([200, 401, 404]))
    expect(seen("ops.status")).toEqual(new Set([200]))
    expect(report.observed.find((entry) => entry.operationId === "ops.items.rename" && entry.status === 400 && entry.code === "NAME_TAKEN")).toBeDefined()
    expect(report.observed.find((entry) => entry.operationId === "ops.items.rename" && entry.status === 409)).toMatchObject({ code: "OPTIMISTIC_CONCURRENCY_FAILED" })
    // Faults, rate limits and an oversized body are not provoked: the report says so rather than passing silently.
    const unexercised = report.unexercised.filter((entry) => entry.operationId === "ops.items.rename").map((entry) => entry.status)
    expect(unexercised).toEqual(expect.arrayContaining(["403", "500", "503", "504"]))
    expect(unexercised).not.toContain("404")
    expect(report.unexercised.filter((entry) => entry.operationId === "ops.status").map((entry) => entry.status).sort()).toEqual(["500", "503", "504"])
  })

  it("drives the declared client against the same handlers: the contract is one declaration for both", async () => {
    const { app } = setup()
    const client = createOperationClient(contracts, { baseUrl: "https://api.example.test", headers: app.authenticatedHeaders, fetch: (url, init) => app.fetch(new Request(url, init)) })
    const renamed = await client.renameItem({ params: { id: ITEM }, body: { name: "From client" } }, { version: 1 })
    expect(renamed).toMatchObject({ ok: true, data: { id: ITEM, name: "From client", version: 2 } })
    expect(await client.renameItem({ params: { id: ITEM }, body: { name: "Again" } }, { version: 1 })).toMatchObject({ ok: false, status: 409, error: { code: "OPTIMISTIC_CONCURRENCY_FAILED" } })
    expect(await client.renameItem({ params: { id: ITEM }, body: { name: "Taken" } }, { version: 2 })).toMatchObject({ ok: false, error: { code: "NAME_TAKEN" } })
    expect(await client.getItem({ params: { id: "00000000-0000-4000-8000-0000000000ff" } })).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } })
    expect(await client.searchItems({ query: { q: "from" } })).toMatchObject({ ok: true, data: { items: [{ name: "From client" }] } })
    expect(await client.status()).toMatchObject({ ok: true, data: { status: "ok" } })
    const anonymous = createOperationClient({ getItem: contracts.getItem }, { baseUrl: "https://api.example.test", fetch: (url, init) => app.fetch(new Request(url, init)) })
    expect(await anonymous.getItem({ params: { id: ITEM } })).toMatchObject({ ok: false, status: 401, error: { code: "UNAUTHORIZED" } })
  })
})

describe("CRUD routes and declared routes in one document", () => {
  it("are documented together and held to the same handlers, behind one router", async () => {
    const provider = inMemoryCrudProvider()
    const crud = buildCrudOpenApiApp({ provider: () => provider })
    const operations = buildOperationsApp()
    const document = generateOpenApiDocument({ ...crud.compiled, operations: Object.values(contracts) }, { title: "Both", version: "1", securitySchemes: SECURITY })
    expect(Object.keys(document.paths).sort()).toEqual(["/items", "/items/{id}", "/items/{id}/name", "/status", "/widgets", "/widgets/{id}"])
    const report = await assertOpenApiMatchesHandlers(crud.compiled, document, {
      fetch: (request) => (new URL(request.url).pathname.startsWith("/widgets") ? crud.fetch(request) : operations.fetch(request)),
      authenticatedHeaders: crud.authenticatedHeaders,
      fixtures: crud.fixtures,
      operations: operations.fixtures,
    })
    const operationIds = new Set(report.observed.map((entry) => entry.operationId))
    expect(operationIds).toEqual(new Set(["openapi.widgets.list", "openapi.widgets.detail", "openapi.widgets.create", "openapi.widgets.update", "openapi.widgets.delete", "ops.items.get", "ops.items.search", "ops.items.rename", "ops.status"]))
  })
})

describe("a handler that drifts from its contract is caught", () => {
  it.each<[string, OperationsVariant, string]>([
    ["a field the output does not declare", { extraOutputField: true }, 'property "internalNote" is not allowed'],
    ["a field the output requires, left out", { missingOutputField: true }, 'missing required property "name"'],
    ["an error code the contract does not declare", { undeclaredCode: true }, "NAME_RESERVED"],
    ["a status the contract does not declare", { undeclaredStatus: true }, "which the operation does not document"],
    ["a success status other than the declared one", { wrongSuccessStatus: true }, "answered 201, which the operation does not document"],
    ["an Idempotency-Key it does not require", { ignoreIdempotencyKey: true }, "ops.items.rename without Idempotency-Key: expected 400, received 200"],
    ["an If-Match it does not require", { ignoreIfMatch: true }, "ops.items.rename without If-Match: expected 428, received 200"],
    ["an authenticated read served without a session", { openRead: true }, "ops.items.search without a session: expected 401, received 200"],
    ["a public route that needs a session", { closedStatus: true }, "ops.status without a session (a public route): expected 200, received 401"],
    ["a required query parameter it does not enforce", { ignoreRequiredQuery: true }, "ops.items.search without q: expected 400, received 200"],
  ])("%s", async (_label, variant, message) => {
    const { app, run } = setup(variant)
    // The scenarios that reach each broken path.
    const operations = {
      ...app.fixtures,
      "ops.items.rename": {
        ...app.fixtures["ops.items.rename"]!,
        errors: [
          ...app.fixtures["ops.items.rename"]!.errors!,
          { name: "with a reserved name", request: () => ({ path: { id: ITEM }, body: { name: "Reserved" }, headers: { "If-Match": `"${String(app.items.get(ITEM)!.version)}"` } }), status: 400, code: "NAME_TAKEN" },
          { name: "with a locked name", request: () => ({ path: { id: ITEM }, body: { name: "Locked" }, headers: { "If-Match": `"${String(app.items.get(ITEM)!.version)}"` } }), status: 423 },
        ],
      },
    }
    const problems = await problemsOf(run(undefined, operations))
    expect(has(problems, message)).toBe(true)
  })

  it("reports every problem, not the first", async () => {
    const { run } = setup({ extraOutputField: true, ignoreIfMatch: true })
    const problems = await problemsOf(run())
    expect(has(problems, 'property "internalNote" is not allowed')).toBe(true)
    expect(has(problems, "without If-Match: expected 428")).toBe(true)
  })
})

describe("a document that drifts from its handlers is caught", () => {
  const edit = (document: OpenApiDocument, change: (document: any) => void): OpenApiDocument => { const copy = structuredClone(document) as unknown as OpenApiDocument; change(copy); return copy }

  it("catches an error code the document drops", async () => {
    const { run, document } = setup()
    const changed = edit(document, (d) => { d.components.responses.Error400_BAD_REQUEST_INVALID_JSON_NAME_TAKEN_REQUIRED_HEADER_MISSING_VALIDATION_ERROR.content["application/json"].schema.allOf[1].properties.code.enum = ["VALIDATION_ERROR"] })
    expect(has(await problemsOf(run(changed)), '"NAME_TAKEN" is not one of')).toBe(true)
  })

  it("catches an output property the document does not describe", async () => {
    const { run, document } = setup()
    const changed = edit(document, (d) => { delete d.paths["/items/{id}"].get.responses["200"].content["application/json"].schema.properties.version })
    expect(has(await problemsOf(run(changed)), 'property "version" is not allowed')).toBe(true)
  })

  it("catches a required parameter documented as optional, and a header the handler requires but the document leaves out", async () => {
    const { run, document } = setup()
    const optional = edit(document, (d) => { d.paths["/items"].get.parameters.find((p: { name: string }) => p.name === "q").required = false })
    expect(has(await problemsOf(run(optional)), "ops.items.search without the optional q: expected 200, received 400")).toBe(true)
    const dropped = edit(document, (d) => { d.paths["/items/{id}/name"].patch.parameters = d.paths["/items/{id}/name"].patch.parameters.filter((p: { name: string }) => p.name !== "If-Match") })
    expect(has(await problemsOf(run(dropped)), "ops.items.rename without the undocumented header If-Match: expected 200, received 428")).toBe(true)
  })

  it("catches a security requirement the handler does not honour", async () => {
    const { run, document } = setup()
    const changed = edit(document, (d) => { d.paths["/status"].get.security = [{ session: [] }] })
    expect(has(await problemsOf(run(changed)), "ops.status without a session: expected 401, received 200")).toBe(true)
  })

  it("catches a method the document does not describe on a documented path", async () => {
    const { run, document } = setup()
    const changed = edit(document, (d) => { delete d.paths["/items/{id}"].get })
    const problems = await problemsOf(run(changed))
    expect(has(problems, "which no handler serves") || has(problems, "does not describe")).toBe(true)
  })
})

describe("every documented route needs a fixture, and every fixture a route", () => {
  it("refuses a fixture for an operation the document does not describe", async () => {
    const { app, run } = setup()
    expect(has(await problemsOf(run(undefined, { ...app.fixtures, "ops.missing": app.fixtures["ops.status"]! })), "ops.missing: a fixture is given, but the document does not describe an operation with this id")).toBe(true)
  })

  it("refuses a documented route without a fixture", async () => {
    const { app, run } = setup()
    const { "ops.status": _status, ...rest } = app.fixtures
    expect(has(await problemsOf(run(undefined, rest)), "the document describes GET /status, which no handler serves")).toBe(true)
  })

  it("holds a fixture whose valid request the handler refuses to a failing report", async () => {
    const { app, run } = setup()
    const bad = { ...app.fixtures, "ops.items.get": { request: () => ({ path: { id: "00000000-0000-4000-8000-0000000000ff" } }) } }
    expect(has(await problemsOf(run(undefined, bad)), "ops.items.get: expected 200, received 404")).toBe(true)
  })

  it("keeps the contract's own example valid for the handler that serves it", async () => {
    const { app } = setup()
    const example = renameItem.examples[0]!
    const response = await app.fetch(new Request(`https://api.example.test/items/${ITEM}/name`, { method: "PATCH", headers: { [SESSION_HEADER]: "ok", "Idempotency-Key": "k", "If-Match": '"1"', "content-type": "application/json" }, body: JSON.stringify(example.request!.body) }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ id: ITEM, name: "Renamed", version: 2 })
  })
})
