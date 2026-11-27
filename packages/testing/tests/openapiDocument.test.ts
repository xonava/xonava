import { describe, expect, it } from "vitest"
import { validateOpenApiDocument } from "../src/openapi/index.js"

const valid = () => ({
  openapi: "3.1.0",
  info: { title: "t", version: "1" },
  paths: {
    "/things/{id}": {
      get: {
        operationId: "things.get",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "ok", content: { "application/json": { schema: { $ref: "#/components/schemas/Thing" } } } }, "404": { $ref: "#/components/responses/NotFound" } },
        security: [{ session: [] }],
      },
    },
  },
  components: {
    schemas: { Thing: { type: "object", properties: { id: { type: "string" } } } },
    responses: { NotFound: { description: "missing", content: { "application/json": { schema: { type: "object" } } } } },
    securitySchemes: { session: { type: "apiKey", in: "cookie", name: "sid" } },
  },
})
const mutate = (change: (document: ReturnType<typeof valid>) => void) => { const document = valid(); change(document); return validateOpenApiDocument(document) }

describe("structural check of an OpenAPI document", () => {
  it("accepts a well-formed document", () => {
    expect(validateOpenApiDocument(valid())).toEqual([])
  })

  it("refuses what is not a document", () => {
    expect(validateOpenApiDocument(null)).toEqual(["the document is not an object"])
    expect(validateOpenApiDocument([])).toEqual(["the document is not an object"])
    expect(mutate((d) => { (d as { paths: unknown }).paths = [] })).toContain("paths must be an object")
    expect(validateOpenApiDocument({ ...valid(), later: 1n })).toContain("the document is not plain JSON")
    expect(validateOpenApiDocument({ ...valid(), when: new Date(0) })).toContain("the document is not plain JSON")
    expect(validateOpenApiDocument({ ...valid(), later: undefined })).toContain("the document is not plain JSON")
    expect(validateOpenApiDocument({ ...valid(), later: () => 1 })).toContain("the document is not plain JSON")
    expect(validateOpenApiDocument({ ...valid(), later: Number.NaN })).toContain("the document is not plain JSON")
    expect(validateOpenApiDocument({ ...valid(), later: [Symbol("x")] })).toContain("the document is not plain JSON")
    expect(validateOpenApiDocument({ ...valid(), later: Object.create(null) as object })).toEqual([])
    expect(validateOpenApiDocument({ ...valid(), later: [null, 1, "x", true, { a: 1.5 }] })).toEqual([])
  })

  it("checks the version and info", () => {
    expect(mutate((d) => { d.openapi = "3.0.3" })).toEqual(['openapi must be 3.1.x, received "3.0.3"'])
    expect(mutate((d) => { (d as { openapi: unknown }).openapi = 3.1 })).toEqual(["openapi must be 3.1.x, received 3.1"])
    expect(mutate((d) => { d.info.title = "" })).toEqual(["info needs a title and a version"])
    expect(mutate((d) => { d.info.version = "" })).toEqual(["info needs a title and a version"])
    expect(mutate((d) => { (d as { info: unknown }).info = null })).toEqual(["info needs a title and a version"])
  })

  it("checks operations, parameters and responses", () => {
    const get = (d: ReturnType<typeof valid>) => d.paths["/things/{id}"].get as Record<string, unknown>
    expect(mutate((d) => { delete get(d).operationId })).toEqual(["GET /things/{id}: operationId is missing"])
    expect(mutate((d) => { d.paths["/things/{id}"] = { ...d.paths["/things/{id}"], ...{ delete: { ...get(d) } } } as never })).toEqual(["DELETE /things/{id}: operationId things.get is used twice"])
    expect(mutate((d) => { get(d).parameters = [] })).toEqual(["GET /things/{id}: path parameter {id} is not declared"])
    expect(mutate((d) => { get(d).parameters = [{ name: "id", in: "path", required: true, schema: {} }, { name: "x", in: "path", required: true, schema: {} }] })).toEqual(["GET /things/{id}: path parameter x is not in the path"])
    expect(mutate((d) => { get(d).parameters = [{ name: "id", in: "path", required: false, schema: {} }] })).toEqual(["GET /things/{id}: path parameter id must be required"])
    expect(mutate((d) => { get(d).parameters = [{ name: "id", in: "path", required: true, schema: {} }, { name: "id", in: "path", required: true, schema: {} }] })).toEqual(["GET /things/{id}: parameter path:id is declared twice"])
    expect(mutate((d) => { get(d).parameters = [{ name: "id", in: "path", required: true }] })).toEqual(["GET /things/{id}: parameter path:id has no schema"])
    expect(mutate((d) => { get(d).parameters = [{ name: "id", in: "nowhere", required: true, schema: {} }] })).toContain("GET /things/{id}: a parameter needs a name and a location")
    expect(mutate((d) => { get(d).parameters = [null] })).toContain("GET /things/{id}: a parameter needs a name and a location")
    expect(mutate((d) => { get(d).responses = {} })).toEqual(["GET /things/{id}: no responses"])
    expect(mutate((d) => { delete get(d).responses })).toEqual(["GET /things/{id}: no responses"])
    expect(mutate((d) => { get(d).responses = { "600": { description: "x" } } })).toEqual(["GET /things/{id}: response key 600 is not a status"])
    expect(mutate((d) => { get(d).responses = { default: { description: "x" }, "200": {} } })).toEqual(["GET /things/{id}: response 200 needs a description"])
    expect(mutate((d) => { get(d).requestBody = {} })).toEqual(["GET /things/{id}: requestBody needs content"])
    expect(mutate((d) => { get(d).requestBody = { content: { "application/json": { schema: { not: {} } } } } })).toEqual(['GET /things/{id}: keyword "not" is not supported by the harness'].map((text) => text.replace("GET /things/{id}:", "GET /things/{id}:")).map((text) => `GET /things/{id}: keyword "not" is not supported by the harness`))
  })

  it("checks paths, references and security", () => {
    expect(mutate((d) => { (d.paths as Record<string, unknown>).things = {} })).toEqual([])
    expect(mutate((d) => { (d.paths as Record<string, unknown>).things = { get: { operationId: "t", responses: { "200": { description: "ok" } } } } })).toEqual(["GET things: a path must start with \"/\""])
    expect(mutate((d) => { (d.paths as Record<string, unknown>)["/x"] = "nope" })).toEqual([])
    expect(mutate((d) => { delete (d.components.schemas as Record<string, unknown>).Thing })).toEqual(["$ref #/components/schemas/Thing does not resolve"])
    expect(mutate((d) => { (d.components.responses.NotFound as unknown) = undefined; delete (d.components as Record<string, unknown>).responses })).toEqual(["GET /things/{id}: response 404 needs a description", "$ref #/components/responses/NotFound does not resolve"])
    expect(mutate((d) => { (d.paths["/things/{id}"].get as Record<string, unknown>).security = [{ missing: [] }] })).toEqual(["GET /things/{id}: security scheme missing is not declared"])
    expect(mutate((d) => { (d.paths["/things/{id}"].get as Record<string, unknown>).security = ["x"] })).toEqual([])
    expect(mutate((d) => { delete (d.components as Record<string, unknown>).securitySchemes })).toEqual(["GET /things/{id}: security scheme session is not declared"])
    expect(mutate((d) => { (d.components.schemas.Thing as Record<string, unknown>).patternProperties = {} })).toEqual(['#/components/schemas/Thing: keyword "patternProperties" is not supported by the harness'])
    expect(mutate((d) => { (d.components.responses.NotFound.content["application/json"].schema as Record<string, unknown>).not = {} })).toEqual(['#/components/responses/NotFound: keyword "not" is not supported by the harness'])
    expect(mutate((d) => { (d.paths["/things/{id}"].get.parameters[0]!.schema as Record<string, unknown>).not = {} })).toEqual(['GET /things/{id}: keyword "not" is not supported by the harness'])
    expect(mutate((d) => { ((d.paths["/things/{id}"].get.responses as unknown as Record<string, { content: { "application/json": { schema: Record<string, unknown> } } }>)["200"]!).content["application/json"].schema = { not: {} } })).toEqual(['GET /things/{id}: keyword "not" is not supported by the harness'])
  })
})
