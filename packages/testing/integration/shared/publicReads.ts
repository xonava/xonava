import { describe, expect, it } from "vitest"
import { defineAbacModule } from "@xonava/core/domain"
import { defineEntity } from "@xonava/core/entity"
import type { EntityDescriptor, PersistenceProvider } from "@xonava/core/persistence"
import { z } from "zod"
import { InMemoryCacheAdapter } from "../../../adapters/src/cache/inMemoryCacheAdapter.js"
import { CRUD } from "../../../adapters/src/http/crud.js"
import { allowAllAbacBundle, allowAllModuleFacts } from "../../../adapters/src/http/__tests__/canonicalRequest.js"
import { bindings, normalizationFor, publicLimits, readPolicy, SESSION_HEADER, TENANT } from "../../../adapters/src/http/__tests__/publicReadFixture.js"
import { generateOpenApiDocument } from "../../../adapters/src/openapi/generateOpenApiDocument.js"

type AuthorRow = { id: string; tenantId: string; name: string; secret: string; status: string }
type PostRow = { id: string; tenantId: string; authorId: string; title: string; secret: string; status: string; deletedAt: Date | null; version: number }

export const prAuthorDescriptor: EntityDescriptor<AuthorRow> = { name: "pr_author", primaryKey: "id", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" }, secret: { type: "string" }, status: { type: "string" } } }
export const prPostDescriptor: EntityDescriptor<PostRow> = { name: "pr_post", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { id: { type: "string" }, tenantId: { type: "string" }, authorId: { type: "string" }, title: { type: "string" }, secret: { type: "string" }, status: { type: "string" }, deletedAt: { type: "datetime", nullable: true }, version: { type: "number" } } }

export const publicReadSeed = {
  authors: [
    { id: "a1", tenantId: TENANT, name: "Ann", secret: "author-secret-1", status: "published" },
    { id: "a2", tenantId: TENANT, name: "Hidden Hal", secret: "author-secret-2", status: "draft" },
    { id: "ax", tenantId: "t2", name: "Foreign", secret: "author-secret-x", status: "published" },
  ] satisfies AuthorRow[],
  posts: [
    { id: "p1", tenantId: TENANT, authorId: "a1", title: "First", secret: "post-secret-1", status: "published", deletedAt: null, version: 1 },
    { id: "p2", tenantId: TENANT, authorId: "a1", title: "Second", secret: "post-secret-2", status: "published", deletedAt: null, version: 1 },
    { id: "p3", tenantId: TENANT, authorId: "a2", title: "Draft", secret: "post-secret-3", status: "draft", deletedAt: null, version: 1 },
    { id: "p4", tenantId: TENANT, authorId: "a1", title: "Gone", secret: "post-secret-4", status: "published", deletedAt: new Date("2026-01-01T00:00:00.000Z"), version: 1 },
    { id: "px", tenantId: "t2", authorId: "ax", title: "Foreign post", secret: "post-secret-x", status: "published", deletedAt: null, version: 1 },
  ] satisfies PostRow[],
}

export interface PublicReadDriver {
  /** A provider whose registry maps the pr_author and pr_post descriptors to tables that hold {@link publicReadSeed}. */
  provider(): PersistenceProvider
}

const catalog = (moduleKey: string) => defineAbacModule({ moduleKey, actions: ["read"], capabilities: [], fields: { status: { key: "status", type: "string", operators: ["equals"] } } })
const limit = { max: 1000, timeWindow: "1 minute", consistency: "best-effort" } as const
const idParams = z.object({ id: z.string() })
const SECRETS = ["version", "secret", "post-secret", "author-secret", "tenantId", "deletedAt", "draft", "Foreign"]

function buildApp(driver: PublicReadDriver) {
  const author = defineEntity({
    moduleKey: "pr.author", routes: { create: false, update: false, delete: false }, cache: false, audit: false, validation: { idParams },
    entity: prAuthorDescriptor, entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true },
    filterableColumns: ["id", "name", "secret", "status"], sortableColumns: ["id", "name", "secret"], searchableColumns: ["name", "secret"], listDefaults: { sortColumn: "id" },
    rateLimit: { list: limit, detail: limit },
    publicRead: { catalog: catalog("pr.author"), list: { policies: [readPolicy("pr.author", "status", "published")], fields: ["id", "name"], limits: publicLimits }, detail: { policies: [readPolicy("pr.author", "status", "published")], fields: ["id", "name"] } },
  } as never)
  const post = defineEntity({
    moduleKey: "pr.posts", routes: { create: false, update: false, delete: false }, cache: false, audit: false, validation: { idParams },
    entity: prPostDescriptor, entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true },
    lifecycle: { kind: "soft-delete", deletedAtField: "deletedAt" },
    filterableColumns: ["id", "title", "secret", "status", "authorId"], sortableColumns: ["id", "title", "secret"], searchableColumns: ["title", "secret"], listDefaults: { sortColumn: "id" },
    rateLimit: { list: limit, detail: limit },
    relations: { author: { kind: "many-to-one", target: () => author, localKey: "authorId", targetKey: "id" } },
    includes: { list: ["author"], detail: ["author"] },
    publicRead: { catalog: catalog("pr.posts"), list: { policies: [readPolicy("pr.posts", "status", "published")], fields: ["id", "title", "authorId"], limits: publicLimits }, detail: { policies: [readPolicy("pr.posts", "status", "published")], fields: ["id", "title", "authorId"] } },
  } as never)
  const cache = new InMemoryCacheAdapter()
  ;(cache as { capabilities: unknown }).capabilities = { tagGenerationConsistency: "linearizable", coherenceScope: "shared" }
  let client = 0
  const mount = (definition: never, moduleKey: string, path: string) => {
    const routeBindings = bindings(moduleKey, path, "public")
    return { routeBindings, handlers: CRUD(definition, {
      adapterDeps: { assertValidCsrf: () => undefined, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: ({ moduleKey: asked }: { moduleKey: string }) => allowAllAbacBundle(asked), resolveClientIp: (request: Request) => request.headers.get("x-client-ip") ?? undefined } as never,
      requestNormalization: normalizationFor(routeBindings), scope: { scope: "tenant" }, createPersistence: () => driver.provider(), getCacheAdapter: () => Promise.resolve(cache),
      resources: [author, post], runtimeCapabilities: { deferredExecution: false, cache: true },
    } as never) }
  }
  const posts = mount(post as never, "pr.posts", "/posts")
  const authors = mount(author as never, "pr.author", "/authors")
  const request = (path: string, headers: Record<string, string> = {}) => new Request(`https://pr.test${path}`, { headers: { "x-client-ip": `198.51.100.${(client += 1) % 250}`, ...headers } })
  return { posts, authors, post, author, request }
}

/** Anonymous list and detail on a real database: projection, policy, tenant scope, soft delete, hidden-field refusals and includes. */
export function definePublicReadSuite(label: string, driver: PublicReadDriver): void {
  describe(`${label}: public reads`, () => {
    it("lists only the policy's rows of the resolved tenant, projected, without soft-deleted rows", async () => {
      const { posts, request } = buildApp(driver)
      const response = await posts.handlers.list(request("/posts?pageSize=5"))
      expect(response.status).toBe(200)
      const result = await response.json() as { rows: unknown[]; rowCount: number }
      expect(result.rows).toEqual([{ id: "p1", title: "First", authorId: "a1" }, { id: "p2", title: "Second", authorId: "a1" }])
      expect(result.rowCount).toBe(2)
      for (const needle of SECRETS) expect(JSON.stringify(result)).not.toContain(needle)
    })

    it("serves a detail through the projection, and answers a row outside the policy, soft-deleted or foreign exactly like a missing one", async () => {
      const { posts, request } = buildApp(driver)
      const ok = await posts.handlers.detail(request("/posts/p1"), { id: "p1" })
      expect(ok.status).toBe(200)
      expect(await ok.json()).toEqual({ id: "p1", title: "First", authorId: "a1" })
      const missing = await posts.handlers.detail(request("/posts/nope"), { id: "nope" })
      for (const id of ["p3", "p4", "px"]) {
        const response = await posts.handlers.detail(request(`/posts/${id}`), { id })
        expect(response.status).toBe(missing.status)
        expect(await response.json()).toEqual(await missing.clone().json())
      }
    })

    it("never lets a session or credentials widen a public answer", async () => {
      const { posts, request } = buildApp(driver)
      const anonymous = await (await posts.handlers.list(request("/posts"))).json()
      const withSession = await (await posts.handlers.list(request("/posts", { [SESSION_HEADER]: "ok", authorization: "Bearer x", cookie: "sid=1" }))).json()
      expect(withSession).toEqual(anonymous)
    })

    it("refuses to filter, sort, search or project by a field outside the projection, with the error of an unknown field", async () => {
      const { posts, request } = buildApp(driver)
      const filter = (field: string, value: unknown) => `filters=${encodeURIComponent(JSON.stringify({ logic: "AND", conditions: [{ field, operator: "eq", value }] }))}`
      const unknown = await posts.handlers.list(request(`/posts?${filter("nonexistent", "x")}`))
      expect(unknown.status).toBe(400)
      for (const query of [filter("secret", "post-secret-1"), filter("status", "draft"), filter("tenantId", "t2"), `sorting=${encodeURIComponent(JSON.stringify([{ id: "secret" }]))}`, "fields=secret", "fields=id,status"]) {
        const response = await posts.handlers.list(request(`/posts?${query}`))
        expect(response.status, query).toBe(400)
        const text = JSON.stringify(await response.json())
        expect(text).not.toContain("secret-")
      }
    })

    it("enforces the public page-size limit", async () => {
      const { posts, request } = buildApp(driver)
      expect((await posts.handlers.list(request("/posts?pageSize=6"))).status).toBe(400)
      expect((await posts.handlers.list(request("/posts?pageSize=5"))).status).toBe(200)
    })

    it("includes a related entity through its own public projection and policy", async () => {
      const { posts, request } = buildApp(driver)
      const response = await posts.handlers.detail(request("/posts/p1?include=author"), { id: "p1" })
      expect(response.status).toBe(200)
      const result = JSON.stringify(await response.json())
      expect(result).toContain("Ann")
      for (const needle of SECRETS) expect(result).not.toContain(needle)
      const hidden = await posts.handlers.detail(request("/posts/p3?include=author"), { id: "p3" })
      expect(hidden.status).toBe(404)
    })

    it("documents public routes with no security requirement and only projected fields", () => {
      const { posts, authors, post, author } = buildApp(driver)
      const scope = { scope: "tenant" } as const
      const document = generateOpenApiDocument({ resources: [{ definition: post as never, routeBindings: posts.routeBindings, scope }, { definition: author as never, routeBindings: authors.routeBindings, scope }] } as never, { title: "t", version: "1" }) as unknown as { paths: Record<string, Record<string, { security?: unknown }>> }
      const text = JSON.stringify(document)
      for (const needle of ["secret", "tenantId", "deletedAt"]) expect(text).not.toContain(needle)
      for (const operations of Object.values(document.paths)) for (const operation of Object.values(operations)) expect(operation.security).toEqual([])
    })
  })
}
