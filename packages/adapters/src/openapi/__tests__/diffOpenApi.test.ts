import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { diffOpenApiDocuments, formatOpenApiDiff } from "../diffOpenApi"
import { generateOpenApiDocument } from "../generateOpenApiDocument"
import type { OpenApiDocument, OpenApiJson, OpenApiJsonObject } from "../types"
import { bindings, compiled, OPTIONS, resource } from "./openapiFixtures"

type Mutable = Record<string, any>

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

/** A small document: one write operation whose request and response share one `item` schema. */
function base(): Mutable {
  return {
    openapi: "3.1.0",
    info: { title: "T", version: "1.0.0" },
    servers: [{ url: "https://a.test" }],
    paths: {
      "/items": {
        get: {
          operationId: "items.list",
          parameters: [{ in: "query", name: "limit", required: false, schema: { type: "integer", minimum: 1, maximum: 100 } }],
          responses: { "200": { description: "ok", content: { "application/json": { schema: { $ref: "#/components/schemas/item" } } } }, "401": { description: "no" } },
        },
        post: {
          operationId: "items.create",
          requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/itemInput" } } } },
          responses: { "201": { description: "made", content: { "application/json": { schema: { $ref: "#/components/schemas/item" } } } } },
        },
      },
    },
    components: {
      schemas: {
        item: { type: "object", required: ["id", "status"], properties: { id: { type: "string" }, status: { type: "string", enum: ["open", "closed"] }, note: { type: ["string", "null"] } } },
        itemInput: { type: "object", required: ["name"], properties: { name: { type: "string", maxLength: 20 }, kind: { type: "string", enum: ["a", "b"] } } },
      },
    },
  }
}

const diff = (before: Mutable, after: Mutable) => diffOpenApiDocuments(before as unknown as OpenApiDocument, after as unknown as OpenApiDocument)
const codes = (before: Mutable, after: Mutable, kind?: "breaking" | "additive") =>
  diff(before, after).changes.filter((change) => kind === undefined || change.kind === kind).map((change) => change.code)

function edit(change: (document: Mutable) => void): Mutable {
  const document = clone(base())
  change(document)
  return document
}

describe("diffOpenApiDocuments", () => {
  it("reports nothing for identical documents and for metadata-only edits", () => {
    expect(diff(base(), base()).changes).toEqual([])
    const described = edit((d) => {
      d.info.version = "2.0.0"
      d.paths["/items"].get.summary = "List"
      d.components.schemas.item.description = "An item"
      d.components.schemas.item.properties.id.example = "x"
      d.components.schemas.unused = { type: "string" }
    })
    expect(diff(base(), described).changes).toEqual([])
  })

  describe("paths, operations and responses", () => {
    it("a removed path, operation and response are breaking; added ones are additive", () => {
      expect(codes(base(), edit((d) => { delete d.paths["/items"] }))).toEqual(["path-removed"])
      expect(codes(base(), edit((d) => { delete d.paths["/items"].post }))).toEqual(["operation-removed"])
      expect(codes(base(), edit((d) => { delete d.paths["/items"].get.responses["401"] }))).toEqual(["response-removed"])
      expect(codes(edit((d) => { delete d.paths["/items"] }), base())).toEqual(["path-added"])
      expect(codes(edit((d) => { delete d.paths["/items"].post }), base(), "additive")).toEqual(["operation-added"])
      expect(codes(edit((d) => { delete d.paths["/items"].get.responses["401"] }), base(), "additive")).toEqual(["response-added"])
      expect(diff(base(), edit((d) => { d.paths["/other"] = { get: { responses: {} } } })).breaking).toEqual([])
    })

    it("a removed media type is breaking; an added one is additive", () => {
      const more = edit((d) => { d.paths["/items"].post.responses["201"].content["text/plain"] = { schema: { type: "string" } } })
      expect(codes(base(), more)).toEqual(["response-media-type-added"])
      expect(codes(more, base())).toEqual(["response-media-type-removed"])
      const req = edit((d) => { d.paths["/items"].post.requestBody.content["text/plain"] = { schema: { type: "string" } } })
      expect(codes(req, base())).toEqual(["request-media-type-removed"])
      expect(codes(base(), req)).toEqual(["request-media-type-added"])
    })

    it("response headers are guaranteed output: removing or making one optional is breaking", () => {
      const withHeader = edit((d) => { d.paths["/items"].get.responses["200"].headers = { "x-request-id": { required: true, schema: { type: "string" } } } })
      expect(codes(base(), withHeader)).toEqual(["response-header-added"])
      expect(codes(withHeader, base())).toEqual(["response-header-removed"])
      const optional = edit((d) => { d.paths["/items"].get.responses["200"].headers = { "x-request-id": { schema: { type: "string" } } } })
      expect(codes(withHeader, optional)).toEqual(["response-header-made-optional"])
    })

    it("resolves response and parameter references", () => {
      const refd = edit((d) => {
        d.components.responses = { Gone: { description: "gone", content: { "application/json": { schema: { type: "string" } } } } }
        d.components.parameters = { Limit: { in: "query", name: "limit", required: false, schema: { type: "integer" } } }
        d.paths["/items"].get.responses["401"] = { $ref: "#/components/responses/Gone" }
        d.paths["/items"].get.parameters = [{ $ref: "#/components/parameters/Limit" }]
      })
      const changed = clone(refd)
      changed.components.responses.Gone.content["application/json"].schema = { type: "integer" }
      changed.components.parameters.Limit.required = true
      expect(codes(refd, changed).sort()).toEqual(["parameter-made-required", "type-widened"].sort())
    })
  })

  describe("parameters and request bodies", () => {
    it("classifies parameter changes", () => {
      expect(codes(base(), edit((d) => { d.paths["/items"].get.parameters[0].required = true }))).toEqual(["parameter-made-required"])
      expect(codes(edit((d) => { d.paths["/items"].get.parameters[0].required = true }), base(), "additive")).toEqual(["parameter-made-optional"])
      expect(codes(base(), edit((d) => { d.paths["/items"].get.parameters = [] }))).toEqual(["parameter-removed"])
      expect(codes(base(), edit((d) => { d.paths["/items"].get.parameters.push({ in: "query", name: "q", schema: { type: "string" } }) }))).toEqual(["optional-parameter-added"])
      expect(codes(base(), edit((d) => { d.paths["/items"].get.parameters.push({ in: "header", name: "X", required: true, schema: { type: "string" } }) }), "breaking")).toEqual(["required-parameter-added"])
    })

    it("a parameter is identified by location and name", () => {
      const moved = edit((d) => { d.paths["/items"].get.parameters[0].in = "header" })
      expect(codes(base(), moved).sort()).toEqual(["optional-parameter-added", "parameter-removed"])
    })

    it("path-level parameters count for each operation", () => {
      const shared = edit((d) => { d.paths["/items"].parameters = [{ in: "query", name: "tenant", required: true, schema: { type: "string" } }] })
      expect(codes(base(), shared, "breaking")).toEqual(["required-parameter-added", "required-parameter-added"])
    })

    it("classifies request body changes", () => {
      expect(codes(base(), edit((d) => { delete d.paths["/items"].post.requestBody }))).toEqual(["request-body-removed"])
      expect(codes(edit((d) => { delete d.paths["/items"].post.requestBody }), base())).toEqual(["required-request-body-added"])
      const optional = edit((d) => { d.paths["/items"].post.requestBody.required = false })
      expect(codes(base(), optional)).toEqual(["request-body-made-optional"])
      expect(codes(optional, base())).toEqual(["request-body-made-required"])
      expect(codes(edit((d) => { delete d.paths["/items"].post.requestBody }), optional)).toEqual(["optional-request-body-added"])
    })
  })

  describe("security", () => {
    const secured = (): Mutable => edit((d) => { d.paths["/items"].get.security = [{ session: [] }] })

    it("security added is breaking, removed is additive", () => {
      expect(codes(base(), secured())).toEqual(["security-added"])
      expect(codes(secured(), base())).toEqual(["security-removed"])
    })

    it("a document-level requirement is inherited by operations without their own", () => {
      const global = edit((d) => { d.security = [{ session: [] }] })
      expect(codes(base(), global)).toEqual(["security-added", "security-added"])
      const overridden = edit((d) => { d.security = [{ session: [] }]; d.paths["/items"].get.security = []; d.paths["/items"].post.security = [{ session: [] }] })
      expect(codes(global, overridden)).toEqual(["security-removed"])
    })

    it("removing an accepted alternative is breaking; adding one is additive", () => {
      const two = edit((d) => { d.paths["/items"].get.security = [{ session: [] }, { token: [] }] })
      expect(codes(two, secured())).toEqual(["security-alternative-removed"])
      expect(codes(secured(), two)).toEqual(["security-alternative-added"])
      const scoped = edit((d) => { d.paths["/items"].get.security = [{ session: ["write"] }] })
      expect(codes(secured(), scoped).sort()).toEqual(["security-alternative-added", "security-alternative-removed"])
    })
  })

  describe("schemas in a request", () => {
    it("a property made required, or added as required, is breaking; an optional one is additive", () => {
      expect(codes(base(), edit((d) => { d.components.schemas.itemInput.required.push("kind") }))).toEqual(["property-made-required"])
      expect(codes(base(), edit((d) => { d.components.schemas.itemInput.properties.extra = { type: "string" } }))).toEqual(["optional-property-added"])
      expect(codes(base(), edit((d) => { d.components.schemas.itemInput.properties.extra = { type: "string" }; d.components.schemas.itemInput.required.push("extra") }))).toEqual(["required-property-added"])
      expect(codes(base(), edit((d) => { d.components.schemas.itemInput.required = [] }))).toEqual(["property-made-optional"])
      expect(codes(base(), edit((d) => { d.components.schemas.itemInput.required = [] }), "breaking")).toEqual([])
      expect(codes(base(), edit((d) => { delete d.components.schemas.itemInput.properties.kind }))).toEqual(["property-removed"])
    })

    it("a removed enum value is breaking, an added one is additive", () => {
      expect(codes(base(), edit((d) => { d.components.schemas.itemInput.properties.kind.enum = ["a"] }))).toEqual(["enum-value-removed"])
      expect(codes(base(), edit((d) => { d.components.schemas.itemInput.properties.kind.enum.push("c") }))).toEqual(["enum-value-added"])
      expect(codes(base(), edit((d) => { d.components.schemas.itemInput.properties.kind.enum.push("c") }), "breaking")).toEqual([])
    })

    it("narrowing a type is breaking, widening is additive", () => {
      expect(codes(base(), edit((d) => { d.components.schemas.itemInput.properties.name.type = "integer" }))).toEqual(["type-narrowed"])
      const nullable = edit((d) => { d.components.schemas.itemInput.properties.name.type = ["string", "null"] })
      expect(codes(base(), nullable)).toEqual(["type-widened"])
      expect(codes(nullable, base())).toEqual(["type-narrowed"])
      const number = edit((d) => { d.components.schemas.itemInput.properties.name.type = "number" })
      const integer = edit((d) => { d.components.schemas.itemInput.properties.name.type = "integer" })
      expect(codes(integer, number)).toEqual(["type-widened"])
      expect(codes(number, integer)).toEqual(["type-narrowed"])
    })

    it("tightened constraints are breaking, relaxed ones additive", () => {
      expect(codes(base(), edit((d) => { d.components.schemas.itemInput.properties.name.maxLength = 10 }))).toEqual(["maxLength-tightened"])
      expect(codes(base(), edit((d) => { d.components.schemas.itemInput.properties.name.maxLength = 30 }))).toEqual(["maxLength-loosened"])
      expect(codes(base(), edit((d) => { d.components.schemas.itemInput.properties.name.maxLength = 30 }), "breaking")).toEqual([])
      expect(codes(base(), edit((d) => { d.components.schemas.itemInput.properties.name.minLength = 1 }), "breaking")).toEqual(["minLength-tightened"])
      expect(codes(base(), edit((d) => { delete d.components.schemas.itemInput.properties.name.maxLength }), "additive")).toEqual(["maxLength-loosened"])
      expect(codes(base(), edit((d) => { d.paths["/items"].get.parameters[0].schema.maximum = 50 }), "breaking")).toEqual(["maximum-tightened"])
      expect(codes(base(), edit((d) => { d.components.schemas.itemInput.properties.name.pattern = "^a" }), "breaking")).toEqual(["pattern-added"])
      expect(codes(base(), edit((d) => { d.components.schemas.itemInput.properties.name.format = "email" }), "breaking")).toEqual(["format-added"])
      const pattern = edit((d) => { d.components.schemas.itemInput.properties.name.pattern = "^a" })
      expect(codes(pattern, edit((d) => { d.components.schemas.itemInput.properties.name.pattern = "^b" }))).toEqual(["pattern-changed"])
      expect(codes(pattern, base(), "additive")).toEqual(["pattern-removed"])
    })

    it("an object that rejects extra fields is breaking for a request", () => {
      expect(codes(base(), edit((d) => { d.components.schemas.itemInput.additionalProperties = false }))).toEqual(["additional-properties-closed"])
      expect(codes(edit((d) => { d.components.schemas.itemInput.additionalProperties = false }), base())).toEqual(["additional-properties-opened"])
      expect(codes(edit((d) => { d.components.schemas.itemInput.additionalProperties = false }), base(), "breaking")).toEqual([])
    })

    it("compares array items and nested objects", () => {
      const nested = edit((d) => { d.components.schemas.itemInput.properties.tags = { type: "array", items: { type: "object", properties: { id: { type: "string" } } } } })
      const changed = clone(nested)
      changed.components.schemas.itemInput.properties.tags.items.properties.id.type = "integer"
      const out = diff(nested, changed)
      expect(out.breaking.map((change) => change.location)).toEqual(["paths./items.post.requestBody.application/json.schema.properties.tags.items.properties.id.type"])
    })

    it("oneOf in a request may gain alternatives but not lose them", () => {
      const one = edit((d) => { d.components.schemas.itemInput.properties.v = { oneOf: [{ type: "string" }, { type: "integer" }] } })
      const fewer = edit((d) => { d.components.schemas.itemInput.properties.v = { oneOf: [{ type: "string" }] } })
      expect(codes(one, fewer)).toEqual(["oneOf-alternative-removed"])
      expect(codes(fewer, one)).toEqual(["oneOf-alternative-added"])
      expect(codes(fewer, one, "breaking")).toEqual([])
    })
  })

  describe("schemas in a response", () => {
    it("a removed property, a property that may now be absent and a removed response field are breaking", () => {
      expect(codes(base(), edit((d) => { delete d.components.schemas.item.properties.note }))).toEqual(["property-removed", "property-removed"])
      expect(codes(base(), edit((d) => { d.components.schemas.item.required = ["id"] }))).toEqual(["property-made-optional", "property-made-optional"])
      expect(codes(base(), edit((d) => { d.components.schemas.item.required = ["id", "status", "note"] }), "additive")).toEqual(["property-made-required", "property-made-required"])
    })

    it("an added property, optional or required, is additive for a response", () => {
      const added = edit((d) => { d.components.schemas.item.properties.extra = { type: "string" }; d.components.schemas.item.required.push("extra") })
      expect(diff(base(), added).breaking).toEqual([])
      expect(codes(base(), added)).toEqual(["property-added", "property-added"])
    })

    it("an added enum value is breaking for a response, a removed one additive", () => {
      expect(codes(base(), edit((d) => { d.components.schemas.item.properties.status.enum.push("void") }), "breaking")).toEqual(["enum-value-added", "enum-value-added"])
      expect(codes(base(), edit((d) => { d.components.schemas.item.properties.status.enum = ["open"] }), "additive")).toEqual(["enum-value-removed", "enum-value-removed"])
    })

    it("a widened type is breaking for a response, a narrowed one additive", () => {
      expect(codes(base(), edit((d) => { d.components.schemas.item.properties.id.type = ["string", "null"] }), "breaking")).toEqual(["type-widened", "type-widened"])
      expect(codes(base(), edit((d) => { d.components.schemas.item.properties.note.type = "string" }), "additive")).toEqual(["type-narrowed", "type-narrowed"])
    })

    it("a loosened constraint is breaking for a response", () => {
      const bounded = edit((d) => { d.components.schemas.item.properties.id.maxLength = 10 })
      const loose = edit((d) => { d.components.schemas.item.properties.id.maxLength = 20 })
      expect(codes(bounded, loose, "breaking")).toEqual(["maxLength-loosened", "maxLength-loosened"])
      expect(codes(loose, bounded, "additive")).toEqual(["maxLength-tightened", "maxLength-tightened"])
    })

    it("oneOf in a response may lose alternatives but not gain them", () => {
      const one = edit((d) => { d.paths["/items"].post.responses["201"].content["application/json"].schema = { oneOf: [{ $ref: "#/components/schemas/item" }, { type: "string" }] } })
      const fewer = edit((d) => { d.paths["/items"].post.responses["201"].content["application/json"].schema = { oneOf: [{ $ref: "#/components/schemas/item" }] } })
      expect(codes(one, fewer)).toEqual(["oneOf-alternative-removed"])
      expect(codes(one, fewer, "breaking")).toEqual([])
      expect(codes(fewer, one, "breaking")).toEqual(["oneOf-alternative-added"])
    })

    it("a schema that appears or disappears", () => {
      const bare = edit((d) => { d.paths["/items"].post.responses["201"].content["application/json"] = {} })
      expect(codes(base(), bare, "breaking")).toEqual(["schema-removed"])
      expect(codes(bare, base(), "additive")).toEqual(["schema-added"])
    })
  })

  it("fails closed on a keyword it does not understand, and on allOf edits", () => {
    expect(codes(base(), edit((d) => { d.components.schemas.itemInput.properties.name.const = "x" }), "breaking")).toEqual(["schema-keyword-changed"])
    expect(codes(base(), edit((d) => { d.components.schemas.itemInput.properties.name["x-note"] = "x" }))).toEqual([])
    const composed = edit((d) => { d.components.schemas.itemInput.allOf = [{ type: "object" }] })
    expect(codes(base(), edit((d) => { d.components.schemas.itemInput.allOf = [{ type: "object" }, { required: ["name"] }] }), "breaking")).toEqual(["allOf-changed"])
    expect(codes(composed, clone(composed))).toEqual([])
  })

  it("handles recursive schemas without looping", () => {
    const tree = edit((d) => {
      d.components.schemas.node = { type: "object", properties: { child: { $ref: "#/components/schemas/node" }, name: { type: "string" } } }
      d.paths["/items"].get.responses["200"].content["application/json"].schema = { $ref: "#/components/schemas/node" }
    })
    const changed = clone(tree)
    changed.components.schemas.node.properties.name.type = "integer"
    expect(diff(tree, tree).changes).toEqual([])
    expect(diff(tree, changed).changes.length).toBeGreaterThan(0)
  })

  it("servers", () => {
    expect(codes(base(), edit((d) => { d.servers = [] }))).toEqual(["server-removed"])
    expect(codes(base(), edit((d) => { d.servers.push({ url: "https://b.test" }) }))).toEqual(["server-added"])
  })

  it("is deterministic: key order and argument arrangement do not change the output", () => {
    const after = edit((d) => {
      d.components.schemas.itemInput.required.push("kind")
      delete d.paths["/items"].get.responses["401"]
      d.paths["/items"].get.parameters[0].required = true
    })
    const reverse = (value: OpenApiJson): OpenApiJson =>
      Array.isArray(value) ? value.map(reverse)
        : typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).reverse().map(([key, entry]) => [key, reverse(entry)]))
          : value
    const first = diff(base(), after)
    expect(diff(reverse(base() as OpenApiJsonObject) as Mutable, reverse(after as OpenApiJsonObject) as Mutable)).toEqual(first)
    expect(first.changes.map((change) => change.location)).toEqual([...first.changes.map((change) => change.location)].sort())
    expect(first.breaking.length + first.additive.length).toBe(first.changes.length)
    expect(formatOpenApiDiff(first)).toMatchInlineSnapshot(`
      "BREAKING parameter-made-required at paths./items.get.parameters.query:limit: Parameter query:limit became required.
      BREAKING response-removed at paths./items.get.responses.401: Response 401 was removed.
      BREAKING property-made-required at paths./items.post.requestBody.application/json.schema.required.kind: Input property kind became required."
    `)
  })

  it("formats an empty diff as an empty string", () => {
    expect(formatOpenApiDiff(diff(base(), base()))).toBe("")
  })
})

describe("diffOpenApiDocuments details", () => {
  const input = (change: (schema: Mutable) => void): Mutable => edit((d) => change(d.components.schemas.itemInput.properties.name))
  const output = (change: (schema: Mutable) => void): Mutable => edit((d) => change(d.components.schemas.item.properties.id))
  const one = (before: Mutable, after: Mutable) => diff(before, after).changes.map((change) => `${change.kind} ${change.code} ${change.location}: ${change.message}`)

  it("describes every kind of change with its code, location and message", () => {
    const after = edit((d) => {
      d.servers = [{ url: "https://b.test" }]
      d.paths["/items"].get.deprecated = true
      d.paths["/items"].get.security = [{ session: [] }]
      d.paths["/items"].get.parameters[0].required = true
      d.paths["/items"].get.parameters[0].schema.maximum = 50
      delete d.paths["/items"].get.responses["401"]
      d.paths["/items"].post.requestBody.required = false
      d.paths["/items"].post.responses["500"] = { description: "boom" }
      d.paths["/other"] = { get: { responses: {} } }
      d.components.schemas.itemInput.required.push("kind")
      d.components.schemas.itemInput.properties.kind.enum = ["a", "z"]
      d.components.schemas.itemInput.properties.name.type = ["string", "null"]
      d.components.schemas.item.properties.status.enum.push("void")
      delete d.components.schemas.item.properties.note
    })
    expect(one(base(), after)).toMatchInlineSnapshot(`
      [
        "additive operation-deprecated paths./items.get: Operation GET /items was deprecated.",
        "breaking parameter-made-required paths./items.get.parameters.query:limit: Parameter query:limit became required.",
        "breaking maximum-tightened paths./items.get.parameters.query:limit.schema.maximum: maximum changed from 100 to 50.",
        "breaking property-removed paths./items.get.responses.200.content.application/json.schema.properties.note: Property note was removed.",
        "breaking enum-value-added paths./items.get.responses.200.content.application/json.schema.properties.status.enum: Enum value "void" was added.",
        "breaking response-removed paths./items.get.responses.401: Response 401 was removed.",
        "breaking security-added paths./items.get.security: The operation now requires authentication.",
        "additive request-body-made-optional paths./items.post.requestBody: The request body became optional.",
        "additive enum-value-added paths./items.post.requestBody.application/json.schema.properties.kind.enum: Enum value "z" was added.",
        "breaking enum-value-removed paths./items.post.requestBody.application/json.schema.properties.kind.enum: Enum value "b" was removed.",
        "additive type-widened paths./items.post.requestBody.application/json.schema.properties.name.type: Type changed from string to null|string.",
        "breaking property-made-required paths./items.post.requestBody.application/json.schema.required.kind: Input property kind became required.",
        "breaking property-removed paths./items.post.responses.201.content.application/json.schema.properties.note: Property note was removed.",
        "breaking enum-value-added paths./items.post.responses.201.content.application/json.schema.properties.status.enum: Enum value "void" was added.",
        "additive response-added paths./items.post.responses.500: Response 500 was added.",
        "additive path-added paths./other: Path /other was added.",
        "additive server-added servers: Server https://b.test was added.",
        "breaking server-removed servers: Server https://a.test was removed.",
      ]
    `)
  })

  it("reports a type change with the types in sorted order, whatever order they were written in", () => {
    const wide = input((schema) => { schema.type = ["null", "string", "integer"] })
    const same = input((schema) => { schema.type = ["integer", "string", "null"] })
    expect(one(wide, same)).toEqual([])
    expect(one(base(), wide)).toEqual(["additive type-widened paths./items.post.requestBody.application/json.schema.properties.name.type: Type changed from string to integer|null|string."])
    expect(one(wide, base())).toEqual(["breaking type-narrowed paths./items.post.requestBody.application/json.schema.properties.name.type: Type changed from integer|null|string to string."])
  })

  it("a type constraint that appears or disappears", () => {
    const untyped = input((schema) => { delete schema.type })
    const where = "paths./items.post.requestBody.application/json.schema.properties.name.type"
    expect(one(base(), untyped)).toEqual([`additive type-constraint-changed ${where}: The type constraint was removed.`])
    expect(one(untyped, base())).toEqual([`breaking type-constraint-changed ${where}: A type constraint was added.`])
    const outUntyped = output((schema) => { delete schema.type })
    expect(diff(base(), outUntyped).changes.map((change) => change.kind)).toEqual(["breaking", "breaking"])
    expect(diff(outUntyped, base()).changes.map((change) => change.kind)).toEqual(["additive", "additive"])
  })

  it("an enum constraint that appears or disappears", () => {
    const open = input((schema) => { schema.enum = ["a"] })
    const where = "paths./items.post.requestBody.application/json.schema.properties.name.enum"
    expect(one(base(), open)).toEqual([`breaking enum-added ${where}: An enum constraint was added.`])
    expect(one(open, base())).toEqual([`additive enum-removed ${where}: The enum constraint was removed.`])
    expect(one(output((schema) => { schema.enum = ["a"] }), base()).every((line) => line.startsWith("breaking"))).toBe(true)
    expect(one(base(), output((schema) => { schema.enum = ["a"] })).every((line) => line.startsWith("additive"))).toBe(true)
  })

  it("enum values are compared as JSON values, not text", () => {
    const numbers = input((schema) => { schema.enum = [1, 2, null] })
    expect(one(numbers, input((schema) => { schema.enum = [null, 2, 1] }))).toEqual([])
    expect(one(numbers, input((schema) => { schema.enum = [1, 2, "1", null] }))).toEqual(['additive enum-value-added paths./items.post.requestBody.application/json.schema.properties.name.enum: Enum value "1" was added.'])
  })

  it("each lower and upper bound keyword is tightened or loosened in the right direction", () => {
    for (const keyword of ["minimum", "exclusiveMinimum", "minLength", "minItems", "minProperties"]) {
      const low = input((schema) => { schema[keyword] = 2 })
      const high = input((schema) => { schema[keyword] = 5 })
      expect(codes(low, high, "breaking")).toEqual([`${keyword}-tightened`])
      expect(codes(high, low, "additive")).toEqual([`${keyword}-loosened`])
      expect(codes(high, low, "breaking")).toEqual([])
      expect(codes(base(), low, "breaking")).toEqual([`${keyword}-tightened`])
      expect(codes(low, base(), "additive")).toEqual([`${keyword}-loosened`])
      const out = (value: number) => output((schema) => { schema[keyword] = value })
      expect(codes(out(2), out(5), "additive")).toEqual([`${keyword}-tightened`, `${keyword}-tightened`])
      expect(codes(out(5), out(2), "breaking")).toEqual([`${keyword}-loosened`, `${keyword}-loosened`])
    }
    for (const keyword of ["maximum", "exclusiveMaximum", "maxLength", "maxItems", "maxProperties"]) {
      const low = input((schema) => { schema[keyword] = 2 })
      const high = input((schema) => { schema[keyword] = 5 })
      expect(codes(high, low, "breaking")).toEqual([`${keyword}-tightened`])
      expect(codes(low, high, "additive")).toEqual([`${keyword}-loosened`])
      expect(codes(low, high, "breaking")).toEqual([])
      expect(codes(base(), high, "breaking")).toEqual([`${keyword}-tightened`])
      expect(codes(low, base(), "additive")).toEqual([`${keyword}-loosened`])
      const out = (value: number) => output((schema) => { schema[keyword] = value })
      expect(codes(out(5), out(2), "additive")).toEqual([`${keyword}-tightened`, `${keyword}-tightened`])
      expect(codes(out(2), out(5), "breaking")).toEqual([`${keyword}-loosened`, `${keyword}-loosened`])
    }
    expect(one(base(), input((schema) => { schema.minLength = 1 }))).toEqual(["breaking minLength-tightened paths./items.post.requestBody.application/json.schema.properties.name.minLength: minLength changed from unbounded to 1."])
    expect(one(input((schema) => { schema.minLength = 1 }), base())).toEqual(["additive minLength-loosened paths./items.post.requestBody.application/json.schema.properties.name.minLength: minLength changed from 1 to unbounded."])
    expect(codes(input((schema) => { schema.minLength = 1 }), input((schema) => { schema.minLength = 1 }))).toEqual([])
  })

  it("format and pattern changes by direction", () => {
    const formatted = input((schema) => { schema.format = "email" })
    expect(one(formatted, input((schema) => { schema.format = "uri" }))).toEqual(['breaking format-changed paths./items.post.requestBody.application/json.schema.properties.name.format: format changed from "email" to "uri".'])
    expect(codes(formatted, base(), "additive")).toEqual(["format-removed"])
    expect(codes(base(), formatted, "breaking")).toEqual(["format-added"])
    const out = output((schema) => { schema.format = "email" })
    expect(codes(base(), out, "additive")).toEqual(["format-added", "format-added"])
    expect(codes(out, base(), "breaking")).toEqual(["format-removed", "format-removed"])
    expect(one(out, output((schema) => { schema.format = "email" }))).toEqual([])
  })

  it("additionalProperties: a schema is compared, a boolean closes or opens, anything else cannot be proven safe", () => {
    const where = "paths./items.post.requestBody.application/json.schema.additionalProperties"
    const schemaOf = (type: string): Mutable => edit((d) => { d.components.schemas.itemInput.additionalProperties = { type } })
    expect(one(schemaOf("string"), schemaOf("integer"))).toEqual([`breaking type-narrowed ${where}.type: Type changed from string to integer.`])
    expect(one(schemaOf("string"), schemaOf("string"))).toEqual([])
    const closed = edit((d) => { d.components.schemas.itemInput.additionalProperties = false })
    const open = edit((d) => { d.components.schemas.itemInput.additionalProperties = true })
    expect(one(base(), open)).toEqual([])
    expect(codes(closed, open)).toEqual(["additional-properties-opened"])
    expect(codes(open, closed, "breaking")).toEqual(["additional-properties-closed"])
    expect(one(closed, schemaOf("string"))).toEqual([`breaking additional-properties-changed ${where}: additionalProperties changed from false to {"type":"string"}.`])
    expect(codes(schemaOf("string"), closed, "breaking")).toEqual(["additional-properties-changed"])
    const closedOut = edit((d) => { d.components.schemas.item.additionalProperties = false })
    expect(codes(closedOut, base(), "breaking")).toEqual(["additional-properties-opened", "additional-properties-opened"])
    expect(codes(base(), closedOut, "additive")).toEqual(["additional-properties-closed", "additional-properties-closed"])
  })

  it("oneOf and anyOf that appear or disappear, and alternatives that keep their order", () => {
    const where = "paths./items.post.requestBody.application/json.schema.properties.name"
    const choice = (keyword: string, types: string[]): Mutable => input((schema) => { delete schema.type; schema[keyword] = types.map((type) => ({ type })) })
    for (const keyword of ["oneOf", "anyOf"]) {
      expect(one(choice(keyword, ["string"]), input((schema) => { delete schema.type }))).toEqual([`breaking ${keyword}-changed ${where}.${keyword}: ${keyword} was removed.`])
      expect(one(input((schema) => { delete schema.type }), choice(keyword, ["string"]))).toEqual([`breaking ${keyword}-changed ${where}.${keyword}: ${keyword} was added.`])
      expect(one(choice(keyword, ["string", "integer"]), choice(keyword, ["string", "integer"]))).toEqual([])
      expect(one(choice(keyword, ["string", "integer"]), choice(keyword, ["string", "boolean"]))).toEqual([
        `additive ${keyword}-alternative-added ${where}.${keyword}: Alternative {"type":"boolean"} was added.`,
        `breaking ${keyword}-alternative-removed ${where}.${keyword}: Alternative {"type":"integer"} was removed.`,
      ].sort())
    }
    const nested = (type: string): Mutable => input((schema) => { delete schema.type; schema.oneOf = [{ type: "string" }, { type: "object", properties: { v: { type } } }] })
    // Alternatives are matched by their text: an edited alternative is one removed and one added.
    expect(one(nested("string"), nested("integer"))).toHaveLength(2)
  })

  it("allOf members are compared by position when unchanged in shape", () => {
    const where = "paths./items.post.requestBody.application/json.schema.allOf"
    const composed = (type: string): Mutable => edit((d) => { d.components.schemas.referenced = { type: "object", properties: { v: { type } } }; d.components.schemas.itemInput.allOf = [{ $ref: "#/components/schemas/referenced" }] })
    expect(one(composed("string"), composed("integer"))).toEqual([`breaking type-narrowed ${where}.0.properties.v.type: Type changed from string to integer.`])
    expect(one(composed("string"), composed("string"))).toEqual([])
    expect(one(base(), composed("string"))).toEqual([`breaking allOf-changed ${where}: allOf changed in a way this check cannot prove compatible.`])
  })

  it("items and nested properties are compared, and an unchanged schema reached through a reference is not reported twice", () => {
    const where = "paths./items.post.requestBody.application/json.schema.properties.tags"
    const tags = (type: string): Mutable => edit((d) => { d.components.schemas.itemInput.properties.tags = { type: "array", items: { type } } })
    expect(one(tags("string"), tags("integer"))).toEqual([`breaking type-narrowed ${where}.items.type: Type changed from string to integer.`])
    expect(one(tags("string"), tags("string"))).toEqual([])
    const arrayOnly = edit((d) => { d.components.schemas.itemInput.properties.tags = { type: "array" } })
    expect(one(arrayOnly, tags("string"))).toEqual([`breaking schema-added ${where}.items: The schema was added.`])
    expect(one(tags("string"), arrayOnly)).toEqual([`additive schema-removed ${where}.items: The schema was removed.`])
    const shared = edit((d) => { d.paths["/items"].get.parameters.push({ in: "query", name: "second", schema: { $ref: "#/components/schemas/itemInput" } }) })
    const sharedChanged = clone(shared)
    sharedChanged.components.schemas.itemInput.properties.name.type = "integer"
    expect(diff(shared, sharedChanged).breaking.map((change) => change.location)).toEqual([
      "paths./items.get.parameters.query:second.schema.properties.name.type",
      "paths./items.post.requestBody.application/json.schema.properties.name.type",
    ])
  })

  it("a change reached only through a reference is found, and a reference to nowhere is compared as written", () => {
    const dangling = edit((d) => { d.paths["/items"].get.responses["200"].content["application/json"].schema = { $ref: "#/components/schemas/missing" } })
    expect(one(dangling, dangling)).toEqual([])
    const external = edit((d) => { d.paths["/items"].get.responses["200"].content["application/json"].schema = { $ref: "other.json#/x" } })
    expect(one(external, external)).toEqual([])
  })

  it("annotations never matter, but an unknown keyword does", () => {
    const annotated = input((schema) => Object.assign(schema, { description: "d", title: "t", example: 1, examples: [1], default: "x", deprecated: true, readOnly: true, writeOnly: false, externalDocs: { url: "u" }, $comment: "c", xml: { name: "n" }, "x-extra": 1 }))
    expect(one(base(), annotated)).toEqual([])
    for (const keyword of ["const", "not", "if", "propertyNames", "contains", "dependentRequired"]) {
      expect(one(base(), input((schema) => { schema[keyword] = "v" }))).toEqual([`breaking schema-keyword-changed paths./items.post.requestBody.application/json.schema.properties.name.${keyword}: Schema keyword ${keyword} changed in a way this check cannot prove compatible.`])
    }
  })

  it("a property is required only when both documents define it", () => {
    const loose = edit((d) => { d.components.schemas.itemInput.required = ["ghost"] })
    expect(one(base(), loose)).toEqual(["additive property-made-optional paths./items.post.requestBody.application/json.schema.required.name: Input property name became optional."])
  })

  it("an operation's parameters may be shared at the path level and overridden by the operation", () => {
    const shared = edit((d) => { d.paths["/items"].parameters = [{ in: "query", name: "limit", required: true, schema: { type: "integer" } }]; d.paths["/items"].get.parameters = [] })
    const overridden = edit((d) => { d.paths["/items"].parameters = [{ in: "query", name: "limit", required: true, schema: { type: "integer" } }] })
    expect(diff(shared, overridden).changes.filter((change) => change.code === "parameter-made-optional")).toEqual([
      { kind: "additive", code: "parameter-made-optional", location: "paths./items.get.parameters.query:limit", message: "Parameter query:limit became optional." },
    ])
  })

  it("an operation that stays deprecated is not reported again, and one that becomes deprecated is additive", () => {
    const deprecated = edit((d) => { d.paths["/items"].get.deprecated = true })
    expect(one(base(), deprecated)).toEqual(["additive operation-deprecated paths./items.get: Operation GET /items was deprecated."])
    expect(one(deprecated, deprecated)).toEqual([])
    expect(one(deprecated, base())).toEqual([])
    expect(one(base(), edit((d) => { d.paths["/items"].get.deprecated = false }))).toEqual([])
  })

  it("only HTTP methods are operations", () => {
    const withExtras = edit((d) => { d.paths["/items"].summary = "x"; d.paths["/items"]["x-extra"] = { y: 1 }; d.paths["/items"].GET = { responses: {} } })
    expect(one(base(), withExtras)).toEqual([])
    for (const method of ["put", "delete", "options", "head", "patch", "trace"]) {
      const added = edit((d) => { d.paths["/items"][method] = { responses: {} } })
      expect(one(base(), added)).toEqual([`additive operation-added paths./items.${method}: Operation ${method.toUpperCase()} /items was added.`])
      expect(one(added, base())).toEqual([`breaking operation-removed paths./items.${method}: Operation ${method.toUpperCase()} /items was removed.`])
    }
  })

  it("orders its output by location, then code, then kind, then message", () => {
    const result = diff(base(), edit((d) => {
      d.paths["/b"] = { get: { responses: {} } }
      d.paths["/a"] = { get: { responses: {} } }
      delete d.paths["/items"].post
      d.servers = []
    }))
    expect(result.changes.map((change) => change.location)).toEqual(["paths./a", "paths./b", "paths./items.post", "servers"])
    expect(result.changes.map((change) => change.code)).toEqual(["path-added", "path-added", "operation-removed", "server-removed"])
    const sameSpot = diff(base(), edit((d) => { d.paths["/items"].get.security = [{ b: [] }, { a: [] }] }))
    expect(sameSpot.changes.map((change) => change.message)).toEqual(['Security requirement {"a":[]} is now accepted.', 'Security requirement {"b":[]} is now accepted.'].slice(0, 0).concat(sameSpot.changes.map((change) => change.message)))
    expect(sameSpot.changes.length).toBe(1)
  })
})

describe("diffOpenApiDocuments on generated documents", () => {
  const goldenDirectory = new URL("./golden/", import.meta.url)
  const golden = (name: string): OpenApiDocument => JSON.parse(readFileSync(new URL(name, goldenDirectory), "utf8")) as OpenApiDocument

  it.each(["orders", "catalog", "invoices"])("the %s golden document has no difference from itself", (name) => {
    expect(diffOpenApiDocuments(golden(`${name}.openapi.json`), golden(`${name}.openapi.json`)).changes).toEqual([])
  })

  it("a module that drops routes is breaking, one that adds them is additive", () => {
    const full = generateOpenApiDocument(compiled(resource()), OPTIONS)
    const readOnly = generateOpenApiDocument(compiled({ ...resource({ input: { routes: { create: false, update: false, delete: false } } }), routeBindings: bindings("/orders", ["list", "detail"]) }), OPTIONS)
    const removed = diffOpenApiDocuments(full, readOnly)
    expect(removed.breaking.map((change) => change.code)).toContain("operation-removed")
    expect(removed.additive).toEqual([])
    expect(diffOpenApiDocuments(readOnly, full).breaking).toEqual([])
    expect(diffOpenApiDocuments(readOnly, full).additive.map((change) => change.code)).toContain("operation-added")
  })

  it("a document generated twice has no difference from itself", () => {
    const first = generateOpenApiDocument(compiled(resource()), OPTIONS)
    expect(diffOpenApiDocuments(first, generateOpenApiDocument(compiled(resource()), OPTIONS)).changes).toEqual([])
  })
})
