import { describe, expect, it } from "vitest"
import { generateOpenApiDocument, type OpenApiDocument } from "../../adapters/src/openapi/index.js"
import { assertOpenApiMatchesHandlers, OpenApiMismatchError, type OpenApiHarnessOptions } from "../src/openapi/index.js"
import { buildCrudOpenApiApp, inMemoryCrudProvider, TENANT } from "../integration/shared/crudOpenApi.js"

const SECURITY = { session: { type: "apiKey", in: "header", name: "x-test-session" } } as const

function setup(options: { publicCatalog?: boolean } = {}) {
  const provider = inMemoryCrudProvider()
  const app = buildCrudOpenApiApp({
    provider: () => provider,
    ...(options.publicCatalog ? { publicCatalog: { seed: async () => { const row = { id: crypto.randomUUID(), tenantId: TENANT, title: "listed" }; provider.rows.set(row.id, row); return row } } } : {}),
  })
  const document = generateOpenApiDocument(app.compiled, { title: "Widgets", version: "1", securitySchemes: SECURITY })
  const run = (changed: unknown = document, over: Partial<OpenApiHarnessOptions> = {}) =>
    assertOpenApiMatchesHandlers(app.compiled, changed, { fetch: app.fetch, authenticatedHeaders: app.authenticatedHeaders, fixtures: app.fixtures, ...over })
  const edit = (change: (document: any) => void) => { const copy = structuredClone(document) as unknown as OpenApiDocument; change(copy); return copy }
  return { app, document, run, edit, provider }
}
const problemsOf = async (promise: Promise<unknown>): Promise<string[]> => {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(OpenApiMismatchError)
  return (error as OpenApiMismatchError).problems as string[]
}

describe("a document generated from CRUD() against the real handlers", () => {
  it("matches, provokes every status a client can cause, and reports what it did not", async () => {
    const { run } = setup()
    const report = await run()
    expect(new Set(report.observed.map((entry) => entry.status))).toEqual(new Set([200, 201, 400, 401, 404, 409, 413, 415, 428]))
    // Faults and a denied capability are not provoked; a create conflicts only through a reused Idempotency-Key, which this in-memory port does not track.
    const bySt = (status: string) => report.unexercised.filter((entry) => entry.status === status).map((entry) => entry.operationId).sort()
    const all = ["list", "detail", "create", "update", "delete"].map((action) => `openapi.widgets.${action}`).sort()
    for (const status of ["403", "500", "503", "504"]) expect(bySt(status)).toEqual(all)
    expect(bySt("409")).toEqual(["openapi.widgets.create"])
    expect(report.unexercised.length).toBe(21)
    expect(report.observed.find((entry) => entry.status === 428)).toMatchObject({ code: "PRECONDITION_REQUIRED" })
    expect(report.observed.find((entry) => entry.status === 409)).toMatchObject({ code: "CONFLICT" })
  })

  it("catches a delete documented as not needing If-Match, which the handler requires", async () => {
    const { run, edit } = setup()
    const document = edit((d) => { d.paths["/widgets/{id}"].delete.parameters.find((p: { name: string }) => p.name === "If-Match").required = false })
    expect(await problemsOf(run(document))).toContain("openapi.widgets.delete without the optional If-Match: expected 200, received 428 {\"error\":\"A precondition header is required\",\"code\":\"PRECONDITION_REQUIRED\",\"details\":{\"header\":\"If-Match\"}}")
  })

  it("catches an Idempotency-Key documented as optional", async () => {
    const { run, edit } = setup()
    const document = edit((d) => { d.paths["/widgets"].post.parameters.find((p: { name: string }) => p.name === "Idempotency-Key").required = false })
    expect((await problemsOf(run(document))).some((problem) => problem.includes("without the optional Idempotency-Key: expected 201, received 400"))).toBe(true)
  })

  it("catches a required header documented without its missing response", async () => {
    const { run, edit } = setup()
    const document = edit((d) => { delete d.paths["/widgets"].post.parameters.find((p: { name: string }) => p.name === "Idempotency-Key")["x-xonava-missing-response"] })
    expect(await problemsOf(run(document))).toContain("openapi.widgets.create: required header parameter Idempotency-Key documents no response for its absence")
  })

  it("catches a wrong missing-response code", async () => {
    const { run, edit } = setup()
    const document = edit((d) => { d.paths["/widgets/{id}"].patch.parameters.find((p: { name: string }) => p.name === "If-Match")["x-xonava-missing-response"] = { status: 409, code: "CONFLICT" } })
    expect((await problemsOf(run(document))).some((problem) => problem.startsWith("openapi.widgets.update without If-Match: expected 409, received 428"))).toBe(true)
  })

  it("catches a status the operation does not document", async () => {
    const { run, edit } = setup()
    const document = edit((d) => { delete d.paths["/widgets/{id}"].patch.responses["409"] })
    const problems = await problemsOf(run(document))
    expect(problems.some((problem) => problem.includes("(PATCH /widgets/{id}) answered 409, which the operation does not document"))).toBe(true)
  })

  it("accepts a status the operation documents as the default", async () => {
    const { run, edit } = setup()
    const document = edit((d) => { d.paths["/widgets/{id}"].patch.responses.default = d.paths["/widgets/{id}"].patch.responses["409"]; delete d.paths["/widgets/{id}"].patch.responses["409"] })
    await expect(run(document)).resolves.toBeDefined()
  })

  it("catches a body that does not match its schema, including a wrong error code", async () => {
    const { run, edit } = setup()
    const wrongType = edit((d) => { d.components.schemas.widget.properties.quantity = { type: "string" } })
    expect((await problemsOf(run(wrongType))).some((problem) => problem.includes("$.quantity: expected string, received integer"))).toBe(true)
    const wrongCode = edit((d) => { d.components.responses.NotFound.content["application/json"].schema.allOf[1].properties.code.enum = ["GONE"] })
    expect((await problemsOf(run(wrongCode))).some((problem) => problem.includes('"NOT_FOUND" is not one of ["GONE"]'))).toBe(true)
    const extra = edit((d) => { delete d.components.schemas.widgetList.properties.rowCount })
    expect((await problemsOf(run(extra))).some((problem) => problem.includes('property "rowCount" is not allowed'))).toBe(true)
  })

  it("catches a missing required response header and a body served as another content type", async () => {
    const { run, app, document } = setup()
    const strip = (name: string) => (request: Request) => app.fetch(request).then((response) => { const headers = new Headers(response.headers); headers.delete(name); return new Response(response.body, { status: response.status, headers }) })
    expect((await problemsOf(run(document, { fetch: strip("x-request-id") }))).some((problem) => problem.includes("without the documented header x-request-id"))).toBe(true)
    const textual = (request: Request) => app.fetch(request).then((response) => { const headers = new Headers(response.headers); headers.set("content-type", "text/plain"); return new Response(response.body, { status: response.status, headers }) })
    expect((await problemsOf(run(document, { fetch: textual }))).some((problem) => problem.includes("with content-type text/plain, not application/json"))).toBe(true)
    const badHeader = (request: Request) => app.fetch(request).then((response) => { const headers = new Headers(response.headers); if (response.status === 503) headers.set("retry-after", "soon"); return new Response(response.body, { status: response.status, headers }) })
    await expect(run(document, { fetch: badHeader })).resolves.toBeDefined()
  })

  it("catches a route that is served but not documented, and one documented but not served", async () => {
    const { run, edit } = setup()
    const missing = edit((d) => { delete d.paths["/widgets/{id}"].delete })
    const problems = await problemsOf(run(missing))
    expect(problems).toContain("openapi.widgets.delete serves DELETE /widgets/{id}, which the document does not describe")
    const extra = edit((d) => { d.paths["/widgets/{id}"].put = structuredClone(d.paths["/widgets/{id}"].patch); d.paths["/widgets/{id}"].put.operationId = "widgets.put" })
    expect(await problemsOf(run(extra))).toContain("the document describes PUT /widgets/{id}, which no handler serves")
  })

  it("catches a method the application serves that the document does not describe", async () => {
    const { run, app, document } = setup()
    const serving = (request: Request) => request.method === "PUT" ? Promise.resolve(Response.json({ ok: true })) : app.fetch(request)
    expect(await problemsOf(run(document, { fetch: serving }))).toContain("PUT /widgets answered 200, but the document does not describe it")
  })

  it("catches security that does not hold in either direction", async () => {
    const { run, edit } = setup()
    const open = edit((d) => { delete d.paths["/widgets"].post.security })
    expect((await problemsOf(run(open))).some((problem) => problem.includes("without a session (a public route): expected 200, received 401"))).toBe(true)
    const secured = edit((d) => { d.paths["/widgets"].get.security = [{ session: [] }] })
    await expect(run(secured)).resolves.toBeDefined()
  })

  it("rejects an invalid document before sending anything", async () => {
    const { run, edit } = setup()
    const sent: string[] = []
    const document = edit((d) => { d.openapi = "2.0" })
    await expect(run(document, { fetch: (request) => { sent.push(request.url); return Promise.resolve(new Response()) } })).rejects.toBeInstanceOf(OpenApiMismatchError)
    expect(sent).toEqual([])
  })

  it("names a missing fixture, and a module that cannot be exercised", async () => {
    const { run, app } = setup()
    expect(await problemsOf(run(undefined, { fixtures: {} }))).toEqual(["openapi.widgets: no fixture is given"])
    const noCreateBody = { "openapi.widgets": { ...app.fixtures["openapi.widgets"]!, create: [] } }
    expect((await problemsOf(run(undefined, { fixtures: noCreateBody }))).some((problem) => problem.includes("openapi.widgets.create: expected 201, received 400"))).toBe(true)
  })

  it("reports the problems together, as one error with its list", async () => {
    const { run, edit } = setup()
    const document = edit((d) => { delete d.paths["/widgets/{id}"].delete; delete d.paths["/widgets/{id}"].patch.responses["409"] })
    const error = await run(document).then(() => undefined, (caught: unknown) => caught as OpenApiMismatchError)
    expect(error!.problems.length).toBeGreaterThan(1)
    expect(error!.message).toContain(`${String(error!.problems.length)} problems`)
    expect(error!.name).toBe("OpenApiMismatchError")
    expect(new OpenApiMismatchError(["one"]).message).toContain("(1 problem)")
  })

  it("reports a binding the module enables without a route", async () => {
    const { run, app } = setup()
    const broken = { resources: [{ ...app.compiled.resources[0]!, routeBindings: {} }] }
    const problems = await problemsOf(assertOpenApiMatchesHandlers(broken, setup().document, { fetch: app.fetch, authenticatedHeaders: app.authenticatedHeaders, fixtures: app.fixtures }))
    expect(problems).toContain("openapi.widgets.list: the route is enabled but has no binding")
    expect(run).toBeDefined()
  })

  it("holds a public route to a real anonymous read, and shows that CRUD() refuses one today", async () => {
    const { run } = setup({ publicCatalog: true })
    const problems = await problemsOf(run())
    // Known limitation (docs/KNOWN-LIMITATIONS.md): the list and detail handlers need an ABAC bundle, which an anonymous caller never has.
    // When they admit an anonymous read, this test starts failing: replace it with a plain match.
    expect(problems.every((problem) => problem.startsWith("openapi.catalog"))).toBe(true)
    expect(problems).toContain("openapi.catalog.list without a session (a public route): expected 200, received 403 {\"error\":\"Forbidden\",\"code\":\"FORBIDDEN\"}")
  })
})
