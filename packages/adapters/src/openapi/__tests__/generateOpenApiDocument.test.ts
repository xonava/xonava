import { describe, expect, it } from "vitest"
import { z } from "zod"
import { ConfigurationError } from "@xonava/core/domain"
import { defineEntity } from "@xonava/core/entity"
import { generateOpenApiDocument } from "../generateOpenApiDocument"
import type { OpenApiDocument, OpenApiJsonObject } from "../types"
import { bindings, compiled, FIELDS, OPTIONS, orderInput, resource, type Row } from "./openapiFixtures"

const gen = (resourceOrResources: Parameters<typeof resource>[0] | readonly ReturnType<typeof resource>[] = {}, options = OPTIONS) =>
  generateOpenApiDocument(compiled(...(Array.isArray(resourceOrResources) ? resourceOrResources as ReturnType<typeof resource>[] : [resource(resourceOrResources as Parameters<typeof resource>[0])])), options)
const operation = (document: OpenApiDocument, path: string, method: string): OpenApiJsonObject => document.paths[path]![method]!
const statuses = (document: OpenApiDocument, path: string, method: string): string[] => Object.keys(operation(document, path, method).responses as object)
const parameters = (document: OpenApiDocument, path: string, method: string) => operation(document, path, method).parameters as Array<{ name: string; in: string; required: boolean; schema: OpenApiJsonObject; "x-xonava-missing-response"?: unknown }>
const parameter = (document: OpenApiDocument, path: string, method: string, name: string) => parameters(document, path, method).find((entry) => entry.name === name)!
const schemas = (document: OpenApiDocument) => document.components.schemas

describe("document skeleton", () => {
  it("is an OpenAPI 3.1 document with the given info, servers and a tag per entity", () => {
    const document = gen({}, { ...OPTIONS, description: "About", servers: [{ url: "https://api.example.test", description: "prod" }, { url: "/v1" }] })
    expect(document.openapi).toBe("3.1.0")
    expect(document.info).toEqual({ title: "Example API", version: "1.2.3", description: "About" })
    expect(document.servers).toEqual([{ url: "https://api.example.test", description: "prod" }, { url: "/v1" }])
    expect((document as unknown as { tags: unknown }).tags).toEqual([{ name: "order" }])
    expect(Object.keys(document)).toEqual(["openapi", "info", "components", "paths", "servers", "tags"])
  })

  it("omits optional sections it has nothing for", () => {
    const document = gen({}, OPTIONS)
    expect(document.info).toEqual({ title: "Example API", version: "1.2.3" })
    expect(document).not.toHaveProperty("servers")
    const empty = generateOpenApiDocument({ resources: [] }, { title: "t", version: "1" })
    expect(empty.paths).toEqual({})
    expect(empty).not.toHaveProperty("tags")
    expect(empty.components).not.toHaveProperty("securitySchemes")
    expect(empty.components).not.toHaveProperty("responses")
    expect(Object.keys(empty.components.schemas)).toEqual(["CreatedOutsideReadScope", "Deleted", "Error", "ErrorIssue", "UpdatedOutsideReadScope"])
  })

  it.each([
    ["title", { ...OPTIONS, title: " " }],
    ["version", { ...OPTIONS, version: "" }],
    ["servers[].url", { ...OPTIONS, servers: [{ url: "" }] }],
  ])("refuses an empty %s", (name, options) => {
    expect(() => gen({}, options as never)).toThrow(new ConfigurationError(`The OpenAPI document cannot be generated: OpenAPI option "${name}" must be a non-empty string. Fix: correct the entity, route binding or generation option the message names, then generate again.`))
  })

  it("refuses something that is not an entity definition", () => {
    expect(() => generateOpenApiDocument({ resources: [{ definition: {} as never, routeBindings: {}, scope: { scope: "tenant" } }] }, OPTIONS)).toThrow("requires entity definitions created by defineEntity()")
  })
})

describe("paths and operations", () => {
  const document = gen()

  it("documents each enabled route with its method, path and operation id", () => {
    expect(Object.keys(document.paths)).toEqual(["/orders", "/orders/{id}"])
    expect(Object.keys(document.paths["/orders"]!)).toEqual(["get", "post"])
    expect(Object.keys(document.paths["/orders/{id}"]!)).toEqual(["delete", "get", "patch"])
    expect(operation(document, "/orders", "get").operationId).toBe("shop.orders.list")
    expect(operation(document, "/orders/{id}", "get").operationId).toBe("shop.orders.detail")
    expect(operation(document, "/orders", "post").operationId).toBe("shop.orders.create")
    expect(operation(document, "/orders/{id}", "patch").operationId).toBe("shop.orders.update")
    expect(operation(document, "/orders/{id}", "delete").operationId).toBe("shop.orders.delete")
    expect(operation(document, "/orders", "get")).toMatchObject({ summary: "List order", tags: ["order"], "x-xonava-route": "route.list" })
    expect(operation(document, "/orders/{id}", "get").summary).toBe("Get order")
    expect(operation(document, "/orders", "post").summary).toBe("Create order")
    expect(operation(document, "/orders/{id}", "patch").summary).toBe("Update order")
    expect(operation(document, "/orders/{id}", "delete").summary).toBe("Delete order")
  })

  it("leaves a disabled route out, with its schemas", () => {
    const readOnly = gen({ input: { routes: { create: false, update: false, delete: false } }, routeBindings: bindings("/orders", ["list", "detail"]) })
    expect(Object.keys(readOnly.paths["/orders"]!)).toEqual(["get"])
    expect(Object.keys(readOnly.paths["/orders/{id}"]!)).toEqual(["get"])
    expect(Object.keys(schemas(readOnly))).toEqual(["Created" + "OutsideReadScope", "Deleted", "Error", "ErrorIssue", "UpdatedOutsideReadScope", "order", "orderList"])
    const noList = gen({ input: { routes: { list: false } }, routeBindings: bindings("/orders", ["detail", "create", "update", "delete"]) })
    expect(Object.keys(noList.paths["/orders"]!)).toEqual(["post"])
    expect(Object.keys(schemas(noList))).toContain("orderCreateInput")
    const noWrite = gen({ input: { routes: { update: false, delete: false } }, routeBindings: bindings("/orders", ["list", "detail", "create"]) })
    expect(Object.keys(schemas(noWrite))).toContain("orderCreateInput")
    expect(Object.keys(schemas(noWrite))).not.toContain("orderUpdateInput")
  })

  it("documents the path parameter, and a UUID unless the entity validates ids itself", () => {
    expect(parameter(document, "/orders/{id}", "get", "id")).toEqual({ name: "id", in: "path", required: true, description: "The record id.", schema: { type: "string", format: "uuid" } })
    const custom = gen({ input: { validation: { createBody: z.object({}), updateBody: z.object({}), idParams: z.object({ id: z.string() }) } } })
    expect(parameter(custom, "/orders/{id}", "get", "id").schema).toEqual({ type: "string", minLength: 1 })
    expect(parameters(document, "/orders", "get").some((entry) => entry.in === "path")).toBe(false)
    expect(parameters(document, "/orders", "post").some((entry) => entry.in === "path")).toBe(false)
  })

  it("sorts parameters path, query, then header, by name", () => {
    expect(parameters(document, "/orders/{id}", "patch").map((entry) => `${entry.in}:${entry.name}`)).toEqual(["path:id", "header:Idempotency-Key", "header:If-Match"])
    expect(parameters(document, "/orders", "get").map((entry) => `${entry.in}:${entry.name}`)).toEqual(["query:consistency", "query:fields", "query:filters", "query:page", "query:pageSize", "query:sorting", "query:total"])
    expect(parameters(document, "/orders/{id}", "get").map((entry) => entry.name)).toEqual(["id", "consistency"])
  })

  it("takes a mounted collection path, and nests nothing else", () => {
    const mounted = gen({ path: "/api/v1/orders" })
    expect(Object.keys(mounted.paths)).toEqual(["/api/v1/orders", "/api/v1/orders/{id}"])
  })
})

describe("query parameters", () => {
  const document = gen()
  const query = (name: string) => parameter(document, "/orders", "get", name)

  it("documents the pagination the handler accepts and nothing for cursors", () => {
    expect(query("page")).toEqual({ name: "page", in: "query", required: false, description: "The 1-based page number. A page starting deeper than the route's `maxOffset` rows (10000 unless the entity or the application sets another) is refused with 400; read deeper with a cursor route.", schema: { type: "integer", minimum: 1, maximum: 1_000_000, default: 1 } })
    expect(query("pageSize")).toEqual({ name: "pageSize", in: "query", required: false, description: "The number of rows per page.", schema: { type: "integer", minimum: 1, maximum: 100, default: 10 } })
    expect(parameters(document, "/orders", "get").map((entry) => entry.name)).not.toEqual(expect.arrayContaining(["cursor"]))
    expect(parameters(document, "/orders", "get").map((entry) => entry.name)).not.toContain("before")
    expect(parameters(document, "/orders", "get").map((entry) => entry.name)).not.toContain("limit")
    expect(query("consistency")).toMatchObject({ required: false, schema: { type: "string", enum: ["eventual", "session", "strong"] } })
    expect(query("fields")).toMatchObject({ required: false, schema: { type: "string", minLength: 1, maxLength: 16384 } })
  })

  it("documents the sort and filter allowlists of the entity", () => {
    expect(query("sorting").schema).toEqual({
      type: "string", maxLength: 65536, contentMediaType: "application/json",
      contentSchema: { type: "array", maxItems: 3, items: { type: "object", properties: { id: { type: "string", enum: ["name", "quantity"] }, desc: { type: "boolean" } }, required: ["id"] } },
    })
    const filters = query("filters").schema as { maxLength: number; contentSchema: { properties: Record<string, unknown> } }
    expect(filters.maxLength).toBe(65536)
    expect(filters.contentSchema.properties).toEqual({
      logic: { enum: ["AND", "OR"] },
      search: { type: "string", description: "Prefix search over: name." },
      conditions: { type: "array", items: { type: "object", properties: {
        field: { type: "string", enum: ["quantity", "status"] },
        operator: { type: "string", enum: ["between", "contains", "endsWith", "eq", "gt", "gte", "in", "isEmpty", "isFalse", "isNotEmpty", "isNotNull", "isNull", "isTrue", "lt", "lte", "neq", "startsWith"] },
        value: {}, logic: { enum: ["AND", "OR"] }, conditions: { type: "array" },
      } } },
    })
  })

  it("closes sorting, filtering and search an entity does not declare", () => {
    const closed = gen({ input: { searchableColumns: [], filterableColumns: [], sortableColumns: [] } })
    const sorting = parameter(closed, "/orders", "get", "sorting").schema as { contentSchema: { maxItems: number; items: { properties: { id: unknown } } } }
    expect(sorting.contentSchema.maxItems).toBe(0)
    expect(sorting.contentSchema.items.properties.id).toEqual({ type: "string" })
    const filters = parameter(closed, "/orders", "get", "filters").schema as { contentSchema: { properties: Record<string, unknown> } }
    expect(filters.contentSchema.properties.conditions).toEqual({ type: "array", maxItems: 0 })
    expect(filters.contentSchema.properties).not.toHaveProperty("search")
  })

  it("documents search under a full-text strategy, which the list serves through its SearchPort", () => {
    const fullText = gen({ input: { searchStrategy: { kind: "fullText", portKey: "search" } } })
    const filters = parameter(fullText, "/orders", "get", "filters").schema as { contentSchema: { properties: Record<string, unknown> } }
    expect(filters.contentSchema.properties).toHaveProperty("search")
    expect(filters.contentSchema.properties.search).toMatchObject({ description: expect.stringContaining("Full-text search") })
    const prefix = gen({ input: { searchStrategy: { kind: "prefix" } } })
    expect((parameter(prefix, "/orders", "get", "filters").schema as { contentSchema: { properties: Record<string, unknown> } }).contentSchema.properties).toHaveProperty("search")
  })

  it("lets a filter name an alias of a filterable column", () => {
    const aliased = gen({ input: { filterFieldMeta: { state: { columnName: "status", kind: "string" }, other: { columnName: "name", kind: "string" } } as never } })
    const filters = parameter(aliased, "/orders", "get", "filters").schema as { contentSchema: { properties: { conditions: { items: { properties: { field: { enum: string[] } } } } } } }
    expect(filters.contentSchema.properties.conditions.items.properties.field.enum).toEqual(["quantity", "state", "status"])
    const noMeta = gen({ input: { filterFieldMeta: { state: { kind: "string" } } as never } })
    expect((parameter(noMeta, "/orders", "get", "filters").schema as { contentSchema: { properties: { conditions: { items: { properties: { field: { enum: string[] } } } } } } }).contentSchema.properties.conditions.items.properties.field.enum).toEqual(["quantity", "status"])
  })
})

describe("idempotency and version headers", () => {
  const document = gen()

  it("requires Idempotency-Key on every write, as CRUD() does by default, and says what its absence answers", () => {
    for (const [path, method] of [["/orders", "post"], ["/orders/{id}", "patch"], ["/orders/{id}", "delete"]] as const) {
      expect(parameter(document, path, method, "Idempotency-Key")).toEqual({
        name: "Idempotency-Key", in: "header", required: true,
        description: "Makes the write replay-safe: the same key with the same request returns the first result.",
        schema: { type: "string", minLength: 1, maxLength: 255 },
        "x-xonava-missing-response": { status: 400, code: "REQUIRED_HEADER_MISSING" },
      })
    }
    expect(parameters(document, "/orders", "get").some((entry) => entry.name === "Idempotency-Key")).toBe(false)
    expect(parameters(document, "/orders/{id}", "get").some((entry) => entry.name === "Idempotency-Key")).toBe(false)
  })


  it("requires If-Match on update and delete of a versioned entity, with a strong entity tag pattern", () => {
    for (const method of ["patch", "delete"] as const) {
      const header = parameter(document, "/orders/{id}", method, "If-Match")
      expect(header.required).toBe(true)
      expect(header["x-xonava-missing-response"]).toEqual({ status: 428, code: "PRECONDITION_REQUIRED" })
      const pattern = new RegExp((header.schema as { pattern: string }).pattern)
      for (const good of ['"3"', "3", '"0"']) expect(pattern.test(good)).toBe(true)
      for (const bad of ['W/"3"', "03", '"-1"', "x", '"3', "3\"", ""]) expect(pattern.test(bad)).toBe(false)
    }
    expect(parameters(document, "/orders", "post").some((entry) => entry.name === "If-Match")).toBe(false)
    expect(parameters(document, "/orders/{id}", "get").some((entry) => entry.name === "If-Match")).toBe(false)
  })

  it("takes the version field from optimisticConcurrency as well as the entity", () => {
    const alt = gen({ input: { entity: { name: "order", primaryKey: "id", tenantField: "tenantId", fields: FIELDS as never }, optimisticConcurrency: { versionField: "version" } } })
    expect(parameter(alt, "/orders/{id}", "patch", "If-Match").required).toBe(true)
    expect(statuses(alt, "/orders/{id}", "delete")).toContain("428")
  })
})

describe("request bodies", () => {
  const document = gen()
  const create = schemas(document).orderCreateInput as { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean; type: string }
  const update = schemas(document).orderUpdateInput as { properties: Record<string, unknown>; required?: string[]; additionalProperties: boolean }

  it("describes create from the writable fields, requiring those that are not nullable", () => {
    expect(operation(document, "/orders", "post").requestBody).toEqual({ required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/orderCreateInput" } } } })
    expect(create.type).toBe("object")
    expect(create.additionalProperties).toBe(false)
    expect(Object.keys(create.properties)).toEqual(["active", "due", "kind", "meta", "name", "note", "placedAt", "price", "quantity", "score", "status"])
    expect(create.required).toEqual(["active", "name", "placedAt", "price", "quantity", "score", "status"])
  })

  it("leaves out what the handlers assign or refuse: key, tenant, version, immutable and scope columns", () => {
    for (const reserved of ["id", "tenantId", "version"]) {
      expect(create.properties).not.toHaveProperty(reserved)
      expect(update.properties).not.toHaveProperty(reserved)
    }
    const immutable = gen({ input: { entity: { name: "order", primaryKey: "id", tenantField: "tenantId", versionField: "version", immutableFields: ["name"], fields: FIELDS as never } } })
    expect(schemas(immutable).orderCreateInput).not.toHaveProperty("properties.name")
    expect(schemas(immutable).orderUpdateInput).not.toHaveProperty("properties.name")
    expect(schemas(immutable).orderCreateInput).toHaveProperty("properties.status")
  })

  it("leaves out the application scope column and the soft-delete columns", () => {
    const application = gen({ input: { entityScope: { kind: "application", field: "kind" }, entity: { name: "order", primaryKey: "id", versionField: "version", fields: FIELDS as never } } as never })
    expect(schemas(application).orderCreateInput).not.toHaveProperty("properties.kind")
    const soft = gen({ input: { lifecycle: { kind: "soft-delete", deletedAtField: "due" } } })
    expect(schemas(soft).orderCreateInput).not.toHaveProperty("properties.due")
    const entityDeleted = gen({ input: { entity: { name: "order", primaryKey: "id", tenantField: "tenantId", versionField: "version", deletedAtField: "due", fields: FIELDS as never } } })
    expect(schemas(entityDeleted).orderCreateInput).not.toHaveProperty("properties.due")
    const plain = gen()
    expect(schemas(plain).orderCreateInput).toHaveProperty("properties.due")
  })

  it("describes update as any subset of the writable fields, minus those the runtime reserves", () => {
    expect(operation(document, "/orders/{id}", "patch").requestBody).toEqual({ required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/orderUpdateInput" } } } })
    expect(update.additionalProperties).toBe(false)
    expect(update).not.toHaveProperty("required")
    expect(Object.keys(update.properties)).toEqual(Object.keys(create.properties))
    const reserved = gen({ update: { protectedFields: ["status", "name"] } })
    expect(Object.keys((schemas(reserved).orderUpdateInput as { properties: object }).properties)).not.toEqual(expect.arrayContaining(["status"]))
    expect(schemas(reserved).orderUpdateInput).not.toHaveProperty("properties.name")
    expect(schemas(reserved).orderCreateInput).toHaveProperty("properties.status")
  })

  it("has no required list when every writable field is nullable or there are none", () => {
    const optional = gen({ input: { searchableColumns: [], filterableColumns: [], sortableColumns: [], entity: { name: "order", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { id: { type: "uuid" }, tenantId: { type: "string" }, version: { type: "number" }, note: { type: "string", nullable: true } } as never } } })
    expect(schemas(optional).orderCreateInput).not.toHaveProperty("required")
    expect(schemas(optional).orderCreateInput).toHaveProperty("properties.note")
    const none = gen({ input: { searchableColumns: [], filterableColumns: [], sortableColumns: [], entity: { name: "order", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { id: { type: "uuid" }, tenantId: { type: "string" }, version: { type: "number" } } as never } } })
    expect((schemas(none).orderCreateInput as { properties: object }).properties).toEqual({})
  })

  it("sends no body with a read or a delete", () => {
    expect(operation(document, "/orders", "get")).not.toHaveProperty("requestBody")
    expect(operation(document, "/orders/{id}", "get")).not.toHaveProperty("requestBody")
    expect(operation(document, "/orders/{id}", "delete")).not.toHaveProperty("requestBody")
  })
})

describe("record, list and outcome schemas", () => {
  const document = gen()

  it("describes a record with every declared field optional and nothing else", () => {
    const record = schemas(document).order as { type: string; properties: Record<string, unknown>; additionalProperties: boolean }
    expect(record.type).toBe("object")
    expect(record.additionalProperties).toBe(false)
    expect(record).not.toHaveProperty("required")
    expect(Object.keys(record.properties)).toEqual(["active", "due", "id", "kind", "meta", "name", "note", "placedAt", "price", "quantity", "score", "status", "tenantId", "version"])
    expect(record.properties.id).toEqual({ type: "string", format: "uuid" })
    expect(record.properties.version).toEqual({ type: "number" })
  })

  it("describes the offset page envelope: a total, whether it is capped, and the page info of a page that ran no count", () => {
    expect(schemas(document).orderList).toEqual({
      type: "object", description: "One page of records.", additionalProperties: false, required: ["rows", "page", "pageSize"],
      properties: {
        rows: { type: "array", items: { $ref: "#/components/schemas/order" } },
        rowCount: expect.objectContaining({ type: "integer", minimum: 0, description: expect.stringContaining("Absent when the page ran no count") }),
        rowCountCapped: expect.objectContaining({ type: "boolean" }),
        page: { type: "integer", minimum: 1 },
        pageSize: { type: "integer", minimum: 1 },
        pageInfo: expect.objectContaining({ type: "object", required: ["kind", "hasNextPage", "hasPreviousPage"], properties: { kind: { const: "offset" }, hasNextPage: { type: "boolean" }, hasPreviousPage: { type: "boolean" } } }),
      },
    })
  })

  it("describes the delete and outside-read-scope outcomes", () => {
    expect(schemas(document).Deleted).toEqual({ type: "object", properties: { message: { const: "Deleted" } }, required: ["message"], additionalProperties: false })
    expect(schemas(document).CreatedOutsideReadScope).toMatchObject({ properties: { success: { const: true }, reason: { const: "CREATED_OUTSIDE_READ_SCOPE" } }, required: ["success", "reason"], additionalProperties: false })
    expect(schemas(document).UpdatedOutsideReadScope).toMatchObject({ properties: { success: { const: true }, reason: { const: "UPDATED_OUTSIDE_READ_SCOPE" } }, required: ["success", "reason"], additionalProperties: false })
  })

  it("answers each operation with its success body", () => {
    const success = (path: string, method: string, status: string) => (operation(document, path, method).responses as Record<string, { content: { "application/json": { schema: unknown } }; headers: unknown; description: string }>)[status]!
    expect(success("/orders", "get", "200").content["application/json"].schema).toEqual({ $ref: "#/components/schemas/orderList" })
    expect(success("/orders/{id}", "get", "200").content["application/json"].schema).toEqual({ $ref: "#/components/schemas/order" })
    expect(success("/orders", "post", "201").content["application/json"].schema).toEqual({ oneOf: [{ $ref: "#/components/schemas/order" }, { $ref: "#/components/schemas/CreatedOutsideReadScope" }] })
    expect(success("/orders/{id}", "patch", "200").content["application/json"].schema).toEqual({ oneOf: [{ $ref: "#/components/schemas/order" }, { $ref: "#/components/schemas/UpdatedOutsideReadScope" }] })
    expect(success("/orders/{id}", "delete", "200").content["application/json"].schema).toEqual({ $ref: "#/components/schemas/Deleted" })
    expect(success("/orders", "get", "200").description).toBe("One page of records.")
    expect(success("/orders/{id}", "get", "200").description).toBe("The record.")
    expect(success("/orders", "post", "201").description).toContain("created record")
    expect(success("/orders/{id}", "patch", "200").description).toContain("updated record")
    expect(success("/orders/{id}", "delete", "200").description).toBe("The record is deleted.")
    expect(Object.keys(success("/orders", "get", "200").headers as object)).toEqual(["x-correlation-id", "x-request-id", "x-xonava-read-fallback", "x-xonava-read-lag-ms", "x-xonava-read-source"])
    expect(Object.keys(success("/orders", "post", "201").headers as object)).toEqual(["x-correlation-id", "x-request-id"])
    expect((success("/orders", "get", "200").headers as Record<string, unknown>)["x-request-id"]).toEqual({ description: "The request id assigned to this request.", required: true, schema: { type: "string" } })
  })
})

describe("status codes", () => {
  it("documents exactly the statuses each handler can answer with", () => {
    const document = gen()
    expect(statuses(document, "/orders", "get")).toEqual(["200", "400", "401", "403", "500", "503", "504"])
    expect(statuses(document, "/orders/{id}", "get")).toEqual(["200", "400", "401", "403", "404", "500", "503", "504"])
    expect(statuses(document, "/orders", "post")).toEqual(["201", "400", "401", "403", "409", "413", "415", "500", "503", "504"])
    expect(statuses(document, "/orders/{id}", "patch")).toEqual(["200", "400", "401", "403", "404", "409", "413", "415", "428", "500", "503", "504"])
    expect(statuses(document, "/orders/{id}", "delete")).toEqual(["200", "400", "401", "403", "404", "409", "413", "415", "428", "500", "503", "504"])
  })

  it("adds 429 for an action the entity rate limits, and only for that action", () => {
    const limited = gen({ input: { rateLimit: { create: { max: 5, timeWindow: 1000, consistency: "atomic" } as never, list: { max: 5, timeWindow: 1000, consistency: "atomic" } as never } } })
    expect(statuses(limited, "/orders", "post")).toContain("429")
    expect(statuses(limited, "/orders", "get")).toContain("429")
    expect(statuses(limited, "/orders/{id}", "get")).not.toContain("429")
    expect(statuses(limited, "/orders/{id}", "patch")).not.toContain("429")
    expect(statuses(limited, "/orders/{id}", "delete")).not.toContain("429")
    expect(limited.components.responses!.TooManyRequests).toMatchObject({ headers: { "Retry-After": { required: false, schema: { type: "string", pattern: "^\\d+$" } } } })
    expect(gen().components.responses).not.toHaveProperty("TooManyRequests")
    const limitedDetail = gen({ input: { rateLimit: { detail: { max: 5, timeWindow: 1000, consistency: "atomic" } as never, update: { max: 5, timeWindow: 1000, consistency: "atomic" } as never, delete: { max: 5, timeWindow: 1000, consistency: "atomic" } as never } } })
    expect(statuses(limitedDetail, "/orders/{id}", "get")).toContain("429")
    expect(statuses(limitedDetail, "/orders/{id}", "patch")).toContain("429")
    expect(statuses(limitedDetail, "/orders/{id}", "delete")).toContain("429")
    expect(statuses(limitedDetail, "/orders", "get")).not.toContain("429")
  })

  it("adds 429 for a quota, and 404 for a flag that hides the route", () => {
    const gated = gen({ input: { quota: { create: { name: "q" } }, flag: { list: { key: "a" }, create: { key: "a", offStatus: 403 } } } })
    expect([statuses(gated, "/orders", "post").includes("429"), statuses(gated, "/orders", "get").includes("429")]).toEqual([true, false])
    expect([statuses(gated, "/orders", "get").includes("404"), statuses(gated, "/orders", "post").includes("404")]).toEqual([true, false])
    const whole = gen({ input: { quota: { name: "q" }, flag: { key: "a", offStatus: 404 } } })
    for (const [path, method] of [["/orders", "get"], ["/orders", "post"], ["/orders/{id}", "delete"]] as const) expect(statuses(whole, path, method)).toEqual(expect.arrayContaining(["404", "429"]))
  })

  it("names every response component after what it answers, with the codes it carries", () => {
    const { responses } = gen().components
    const codes = (name: string) => ((responses![name] as { content: { "application/json": { schema: { allOf: Array<{ properties?: { code: { enum: string[] } } }> } } } }).content["application/json"].schema.allOf[1]!.properties!.code.enum)
    expect(Object.keys(responses!)).toEqual(["BodyNotAccepted", "Conflict", "Forbidden", "GatewayTimeout", "InternalServerError", "InvalidRequestKeyRequired", "NotFound", "PayloadTooLarge", "PreconditionRequired", "ServiceUnavailable", "UnsupportedMediaType", "Unauthorized", "ValidationFailed", "VersionConflict"].sort())
    expect(codes("ValidationFailed")).toEqual(["VALIDATION_ERROR"])
    expect(codes("InvalidRequestKeyRequired")).toEqual(["BAD_REQUEST", "INVALID_JSON", "REQUIRED_HEADER_MISSING", "VALIDATION_ERROR"])
    expect(codes("Unauthorized")).toEqual(["UNAUTHORIZED"])
    expect(codes("Forbidden")).toEqual(["CAPABILITY_REQUIRED", "FORBIDDEN"])
    expect(codes("NotFound")).toEqual(["NOT_FOUND"])
    expect(codes("Conflict")).toEqual(["CONFLICT"])
    expect(codes("VersionConflict")).toEqual(["CONFLICT", "OPTIMISTIC_CONCURRENCY_FAILED"])
    expect(codes("PayloadTooLarge")).toEqual(["REQUEST_BODY_TOO_LARGE"])
    expect(codes("UnsupportedMediaType")).toEqual(["UNSUPPORTED_MEDIA_TYPE"])
    expect(codes("BodyNotAccepted")).toEqual(["BODY_NOT_ACCEPTED"])
    expect(codes("PreconditionRequired")).toEqual(["PRECONDITION_REQUIRED"])
    expect(codes("InternalServerError")).toEqual(["INTERNAL_SERVER_ERROR"])
    expect(codes("ServiceUnavailable")).toEqual(["CANCELLED", "SERVICE_UNAVAILABLE"])
    expect(codes("GatewayTimeout")).toEqual(["TIMEOUT"])
    const retry = (responses!.ServiceUnavailable as { headers: Record<string, { required: boolean }> }).headers["Retry-After"]
    expect(retry!.required).toBe(true)
    expect(responses!.Forbidden).not.toHaveProperty("headers.Retry-After")
    expect(Object.keys((responses!.NotFound as { headers: object }).headers)).toEqual(["x-correlation-id", "x-request-id"])
  })

  it("points each operation at the response of its kind", () => {
    const document = gen()
    const ref = (path: string, method: string, status: string) => (operation(document, path, method).responses as Record<string, { $ref: string }>)[status]!.$ref
    expect(ref("/orders", "get", "400")).toBe("#/components/responses/ValidationFailed")
    expect(ref("/orders", "post", "400")).toBe("#/components/responses/InvalidRequestKeyRequired")
    expect(ref("/orders", "post", "409")).toBe("#/components/responses/Conflict")
    expect(ref("/orders/{id}", "patch", "409")).toBe("#/components/responses/VersionConflict")
    expect(ref("/orders/{id}", "delete", "415")).toBe("#/components/responses/BodyNotAccepted")
    expect(ref("/orders/{id}", "patch", "415")).toBe("#/components/responses/UnsupportedMediaType")
    expect(ref("/orders/{id}", "get", "404")).toBe("#/components/responses/NotFound")
    expect(ref("/orders/{id}", "get", "401")).toBe("#/components/responses/Unauthorized")
  })

  it("describes the error envelope", () => {
    const document = gen()
    expect(schemas(document).Error).toEqual({
      type: "object", description: "The error envelope: a safe message, a stable code and, for some errors, details.", required: ["error", "code"], additionalProperties: false,
      properties: {
        error: { type: "string" }, code: { type: "string" },
        details: { oneOf: [
          { type: "array", items: { $ref: "#/components/schemas/ErrorIssue" } },
          { type: "object", properties: { header: { type: "string" } }, required: ["header"], additionalProperties: false },
          { type: "object", properties: { fields: { type: "array", items: { type: "string" } } }, required: ["fields"], additionalProperties: false },
        ] },
      },
    })
    expect(schemas(document).ErrorIssue).toMatchObject({ required: ["code", "path", "message"], additionalProperties: false })
  })
})

describe("security", () => {
  it("secures every route and lists 401 for each", () => {
    const document = gen()
    for (const [path, method] of [["/orders", "get"], ["/orders/{id}", "get"], ["/orders", "post"], ["/orders/{id}", "patch"], ["/orders/{id}", "delete"]] as const) {
      expect(operation(document, path, method)).toHaveProperty("security", [{ session: [] }])
      expect(statuses(document, path, method)).toContain("401")
    }
    expect(document.components.securitySchemes).toEqual({ session: { type: "apiKey", in: "cookie", name: "sid" } })
  })

  it("refuses a public route, which CRUD handlers cannot serve", () => {
    for (const action of ["list", "detail", "create", "update", "delete"] as const) {
      expect(() => gen({ routeBindings: bindings("/orders", undefined, { [action]: { exposure: "public" } }) })).toThrow("is public")
    }
  })

  it("requires a declared scheme for any authenticated route", () => {
    expect(() => gen({}, { title: "t", version: "1" })).toThrow("options.securitySchemes must declare how a caller authenticates")
    expect(() => gen({}, { title: "t", version: "1", securitySchemes: {} })).toThrow("options.securitySchemes must declare")
    expect(() => gen({}, { ...OPTIONS, securitySchemes: { bad: {} as never } })).toThrow('Security scheme "bad" must be an object with a "type"')
  })

  it("keeps declared schemes even when no route is documented, and then needs none", () => {
    const none = generateOpenApiDocument({ resources: [] }, { ...OPTIONS })
    expect(none.components.securitySchemes).toEqual({ session: { type: "apiKey", in: "cookie", name: "sid" } })
    const disabled = gen({ input: { routes: { list: false, detail: false, create: false, update: false, delete: false } }, routeBindings: {} }, { title: "t", version: "1" })
    expect(disabled.paths).toEqual({})
  })

  it("takes any one of several schemes by default, or the requirements it is given", () => {
    const options = { ...OPTIONS, securitySchemes: { zeta: { type: "http", scheme: "bearer" }, alpha: { type: "apiKey", in: "header", name: "k" } } } as const
    expect(gen({}, options).paths["/orders"]!.get).toHaveProperty("security", [{ alpha: [] }, { zeta: [] }])
    const explicit = gen({}, { ...options, security: [{ zeta: ["read"], alpha: [] }, { alpha: ["b", "a"] }] })
    expect(explicit.paths["/orders"]!.get!.security).toEqual([{ alpha: [], zeta: ["read"] }, { alpha: ["b", "a"] }])
    expect(() => gen({}, { ...options, security: [] })).toThrow("options.security must hold at least one requirement")
    expect(() => gen({}, { ...options, security: [{}] })).toThrow("must name at least one declared scheme")
    expect(() => gen({}, { ...options, security: [{ nope: [] }] })).toThrow('names "nope", which options.securitySchemes does not declare')
  })

  it("describes the CSRF requirement of the writes that have one", () => {
    const document = gen()
    expect(operation(document, "/orders", "post").description).toBe("Requires a valid CSRF token, as the application's `assertValidCsrf` defines it.")
    expect(operation(document, "/orders/{id}", "patch")).toHaveProperty("description")
    expect(operation(document, "/orders/{id}", "delete")).toHaveProperty("description")
    expect(operation(document, "/orders", "get")).not.toHaveProperty("description")
    expect(operation(document, "/orders/{id}", "get")).not.toHaveProperty("description")
    const without = gen({ scope: { scope: "tenant", csrfRequired: false } })
    expect(operation(without, "/orders", "post")).not.toHaveProperty("description")
    const publicScope = gen({ scope: { scope: "public" } })
    expect(operation(publicScope, "/orders", "post")).not.toHaveProperty("description")
    expect(operation(gen({ scope: { scope: "public", csrfRequired: true } }), "/orders", "post")).toHaveProperty("description")
  })
})

describe("determinism", () => {
  it("is byte-identical for the same input, whatever the order of fields and resources", () => {
    const first = JSON.stringify(gen())
    expect(JSON.stringify(gen())).toBe(first)
    const reversedFields = Object.fromEntries(Object.entries(FIELDS).reverse())
    const reordered = gen({ input: { entity: { name: "order", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: reversedFields as never }, filterableColumns: ["quantity", "status"], sortableColumns: ["quantity", "name"] } })
    expect(JSON.stringify(reordered)).toBe(first)
    const other = resource({ path: "/invoices", input: { moduleKey: "shop.invoices", entity: { name: "invoice", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: FIELDS as never } } })
    const otherBound = { ...other, routeBindings: bindings("/invoices", undefined, undefined, "shop.invoices") }
    const forward = JSON.stringify(gen([resource(), otherBound]))
    const backward = JSON.stringify(gen([otherBound, resource()]))
    expect(backward).toBe(forward)
    expect(Object.keys(JSON.parse(forward).paths)).toEqual(["/invoices", "/invoices/{id}", "/orders", "/orders/{id}"])
  })

  it("is plain JSON", () => {
    const document = gen()
    expect(JSON.parse(JSON.stringify(document))).toEqual(document)
  })
})

describe("several modules", () => {
  const second = (overrides: Parameters<typeof resource>[0] = {}) => {
    const base = resource({ path: "/invoices", input: { moduleKey: "shop.invoices", entity: { name: "invoice", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: FIELDS as never } }, ...overrides })
    return { ...base, routeBindings: bindings(overrides.path ?? "/invoices", undefined, undefined, "shop.invoices") }
  }

  it("documents each under its own schemas", () => {
    const document = gen([resource(), second()])
    expect(Object.keys(document.components.schemas)).toEqual(expect.arrayContaining(["order", "orderList", "invoice", "invoiceList", "invoiceCreateInput", "invoiceUpdateInput"]))
    expect((document as unknown as { tags: unknown }).tags).toEqual([{ name: "invoice" }, { name: "order" }])
    expect(operation(document, "/invoices", "get").operationId).toBe("shop.invoices.list")
  })

  it("refuses two modules on one route, one operation id or one schema name", () => {
    expect(() => gen([resource(), second({ path: "/orders" })])).toThrow(/Two routes answer GET \/orders|Operation id|already taken/)
    const clashing = resource({ path: "/invoices", input: { moduleKey: "shop.orders", entity: { name: "invoice", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: FIELDS as never } } })
    expect(() => gen([resource(), { ...clashing, routeBindings: bindings("/invoices") }])).toThrow('Operation id "shop.orders.list" is used by two modules.')
    const sameName = resource({ path: "/more", input: { moduleKey: "shop.more", entity: { name: "order", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: FIELDS as never } } })
    expect(() => gen([resource(), { ...sameName, routeBindings: bindings("/more", undefined, undefined, "shop.more") }])).toThrow('Entity "order" needs the schema name "order", which is already taken.')
  })

  it("refuses an entity named like a shared schema", () => {
    for (const name of ["Error", "ErrorIssue", "Deleted"]) {
      const definition = defineEntity<Row, unknown, unknown>(orderInput({ entity: { name, primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: FIELDS as never } }))
      expect(() => gen({ definition })).toThrow(`Entity "${name}" needs the schema name "${name}", which is already taken.`)
    }
  })
})

describe("a document of routes with runtime settings", () => {
  const pageSizeOf = (overrides: Parameters<typeof resource>[0]) => {
    const document = generateOpenApiDocument(compiled(resource(overrides)), OPTIONS) as unknown as { paths: Record<string, { get: { parameters: Array<{ name: string; schema: unknown }> } }> }
    return document.paths["/orders"]!.get.parameters.find((parameter) => parameter.name === "pageSize")!.schema
  }

  it("states the page size the routes run with: default, runtime, then declaration", () => {
    expect(pageSizeOf({})).toMatchObject({ maximum: 100, default: 10 })
    expect(pageSizeOf({ defaults: { pagination: { pageSize: 5, maxPageSize: 50 } } })).toMatchObject({ maximum: 50, default: 5 })
    expect(pageSizeOf({ defaults: { pagination: { pageSize: 5, maxPageSize: 50 } }, input: { pagination: { strategy: "offset", maxPageSize: 20 } } })).toMatchObject({ maximum: 20, default: 5 })
  })

  it("refuses the settings CRUD() would refuse", () => {
    expect(() => pageSizeOf({ defaults: { pagination: { pageSize: 0 } } })).toThrow(/defaults\.pagination\.pageSize/)
  })
})
