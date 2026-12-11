import { describe, expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { defineEntity } from "@xonava/core/entity"
import { generateOpenApiDocument } from "../generateOpenApiDocument"
import type { OpenApiJsonObject } from "../types"
import { bindings, compiled, OPTIONS } from "./openapiFixtures"

const base = { routes: { create: false, update: false, delete: false }, policy: { skipCapabilityCheck: true }, cache: false, audit: false, entityScope: { kind: "tenant" }, validation: undefined } as const

function graph(includes: { list?: string[]; detail?: string[] } | undefined, limits?: Record<string, number>) {
  const post: ReturnType<typeof defineEntity> = defineEntity({
    ...base, moduleKey: "blog.posts",
    entity: { name: "post", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, authorId: { type: "string" }, title: { type: "string" } } },
    relations: { author: { kind: "many-to-one", target: () => user, localKey: "authorId", targetKey: "id" } },
  } as never)
  const user: ReturnType<typeof defineEntity> = defineEntity({
    ...base, moduleKey: "blog.users",
    entity: { name: "user", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" } } },
    relations: { posts: { kind: "one-to-many", target: () => post, localKey: "id", targetKey: "authorId" } },
    ...(includes ? { includes } : {}),
    ...(limits ? { includeLimits: limits } : {}),
  } as never)
  return generateOpenApiDocument(compiled({ definition: user, routeBindings: bindings("/users", ["list", "detail"], {}, "blog.users"), scope: { scope: "tenant" } } as never), OPTIONS)
}

const schema = (document: ReturnType<typeof graph>, name: string) => document.components.schemas[name] as OpenApiJsonObject

describe("include in the OpenAPI document", () => {
  it("adds nothing for an entity without an allowlist", () => {
    const document = graph(undefined)
    const names = Object.keys(document.components.schemas)
    expect(names.some((name) => name.includes("WithIncludes"))).toBe(false)
    const parameters = document.paths["/users"]!.get!.parameters as Array<{ name: string }>
    expect(parameters.map((entry) => entry.name)).not.toContain("include")
  })

  it("documents the include parameter with the allowlisted paths only on the route that has them", () => {
    const document = graph({ list: ["posts"], detail: ["posts", "posts.author"] }, { maxDepth: 3 })
    const list = (document.paths["/users"]!.get!.parameters as Array<Record<string, unknown>>).find((entry) => entry.name === "include")!
    expect(list.schema).toEqual({ type: "array", items: { type: "string", enum: ["posts"] }, uniqueItems: true })
    expect(list.style).toBe("form")
    expect(list.explode).toBe(false)
    expect(list["x-xonava-include-limits"]).toEqual({ maxDepth: 3 })
    const detail = (document.paths["/users/{id}"]!.get!.parameters as Array<Record<string, unknown>>).find((entry) => entry.name === "include")!
    expect((detail.schema as { items: { enum: string[] } }).items.enum).toEqual(["posts", "posts.author"])
  })

  it("types the included shapes along the path tree and swaps the success schemas", () => {
    const document = graph({ detail: ["posts", "posts.author"] })
    const root = schema(document, "userDetailWithIncludes")
    expect(root.additionalProperties).toBe(false)
    expect((root.properties as Record<string, unknown>).posts).toEqual({ type: "array", items: { $ref: "#/components/schemas/userDetailWithIncludes.posts" } })
    const posts = schema(document, "userDetailWithIncludes.posts")
    expect((posts.properties as Record<string, unknown>).author).toEqual({ oneOf: [{ $ref: "#/components/schemas/userDetailWithIncludes.posts.author" }, { type: "null" }] })
    expect(Object.keys((posts.properties as object))).toContain("title")
    expect(root).not.toHaveProperty("required")
    const ok = (document.paths["/users/{id}"]!.get!.responses as Record<string, { content: { "application/json": { schema: unknown } } }>)["200"]!.content["application/json"].schema
    expect(JSON.stringify(ok)).toContain("userDetailWithIncludes")
    const listOk = JSON.stringify(document.components.schemas.userList)
    expect(listOk).not.toContain("WithIncludes")
  })

  it("rows of a list with an allowlist use the list shape", () => {
    const document = graph({ list: ["posts"] })
    expect(JSON.stringify(document.components.schemas.userList)).toContain("userListWithIncludes")
    expect(schema(document, "userListWithIncludes.posts")).toBeDefined()
  })

  it("is deterministic", () => {
    const first = JSON.stringify(graph({ list: ["posts"], detail: ["posts", "posts.author"] }))
    expect(JSON.stringify(graph({ detail: ["posts.author", "posts"].reverse(), list: ["posts"] }))).toBe(first)
  })

  it("refuses an allowlist that names a relation which does not exist", () => {
    expect(() => graph({ list: ["nope"] })).toThrow(ConfigurationError)
  })
})
