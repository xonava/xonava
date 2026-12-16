import { describe, expect, it } from "vitest"
import { defineAbacModule } from "@xonava/core/domain"
import { defineEntity } from "@xonava/core/entity"
import type { EntityDescriptor, PersistenceProvider } from "@xonava/core/persistence"
import { Predicate } from "@xonava/core/domain"
import { z } from "zod"
import { forAllAsync, type Rng } from "../../../core/src/__tests__/differential/harness.js"
import { InMemoryCacheAdapter } from "../../../adapters/src/cache/inMemoryCacheAdapter.js"
import { CRUD } from "../../../adapters/src/http/crud.js"
import { allowAllAbacBundle, allowAllModuleFacts } from "../../../adapters/src/http/__tests__/canonicalRequest.js"
import { bundle } from "../../../adapters/src/http/__tests__/includeFixture.js"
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
  const mount = (definition: never, moduleKey: string, path: string, exposure: "public" | "authenticated" = "public") => {
    const routeBindings = bindings(moduleKey, path, exposure)
    return { routeBindings, handlers: CRUD(definition, {
      adapterDeps: { assertValidCsrf: () => undefined, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: ({ moduleKey: asked }: { moduleKey: string }) => exposure === "authenticated" ? bundle(asked, { rows: Predicate.eq("status", "published") }) : allowAllAbacBundle(asked), resolveClientIp: (request: Request) => request.headers.get("x-client-ip") ?? undefined } as never,
      requestNormalization: normalizationFor(routeBindings), scope: { scope: "tenant" }, createPersistence: () => driver.provider(), getCacheAdapter: () => Promise.resolve(cache),
      resources: [author, post], runtimeCapabilities: { deferredExecution: false, cache: true },
    } as never) }
  }
  const posts = mount(post as never, "pr.posts", "/posts")
  const authors = mount(author as never, "pr.author", "/authors")
  const privatePosts = mount(post as never, "pr.posts", "/posts", "authenticated")
  const request = (path: string, headers: Record<string, string> = {}) => new Request(`https://pr.test${path}`, { headers: { "x-client-ip": `198.51.100.${(client += 1) % 250}`, ...headers } })
  return { posts, authors, privatePosts, post, author, request }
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

    it("equals the authenticated read under an anonymous-equivalent policy", () => checkPublicReadParity(driver, label), 120_000)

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

const PROJECTION = ["id", "title", "authorId"]
const pickProjected = (row: Record<string, unknown>) => Object.fromEntries(PROJECTION.filter((field) => Object.hasOwn(row, field)).map((field) => [field, row[field]]))

function readQuery(rng: Rng): string {
  const params = new URLSearchParams({ pageSize: String(1 + rng.int(5)) })
  if (rng.bool()) params.set("page", String(1 + rng.int(3)))
  if (rng.bool()) {
    const first = rng.pick(["id", "title"])
    params.set("sorting", JSON.stringify([{ id: first, desc: rng.bool() }, ...(first === "title" && rng.bool() ? [{ id: "id" }] : [])]))
  }
  const conditions: unknown[] = []
  if (rng.bool()) conditions.push({ field: "title", operator: "eq", value: rng.pick(["First", "Second", "Draft", "Gone", "None"]) })
  if (rng.bool(0.4)) conditions.push({ field: "authorId", operator: "eq", value: rng.pick(["a1", "a2"]) })
  if (conditions.length > 0) params.set("filters", JSON.stringify({ logic: rng.pick(["AND", "OR"]), conditions }))
  return params.toString()
}

/**
 * Differential on a real database: a public list or detail equals the authenticated read under the anonymous-equivalent policy
 * (the same predicate) restricted to the projection, for generated queries; and a query naming a hidden field never succeeds.
 */
export async function checkPublicReadParity(driver: PublicReadDriver, label: string): Promise<void> {
  const { posts, privatePosts, request } = buildApp(driver)
  await forAllAsync(`real-database public read list parity (${label})`, readQuery, async (query) => {
    const publicResponse = await posts.handlers.list(request(`/posts?${query}`))
    const privateResponse = await privatePosts.handlers.list(request(`/posts?${query}`, { [SESSION_HEADER]: "ok" }))
    expect(privateResponse.status).toBe(200)
    expect(publicResponse.status, await publicResponse.clone().text()).toBe(200)
    const expected = await privateResponse.json() as { rows: Array<Record<string, unknown>>; rowCount: number }
    const actual = await publicResponse.json() as { rows: unknown[]; rowCount: number }
    expect(actual.rows).toEqual(expected.rows.map(pickProjected))
    expect(actual.rowCount).toBe(expected.rowCount)
  }, { runs: 50, describe: (query) => `?${query}` })
  await forAllAsync(`real-database public read detail parity (${label})`, (rng) => rng.pick(["p1", "p2", "p3", "p4", "px", "nope"]), async (id) => {
    const publicResponse = await posts.handlers.detail(request(`/posts/${id}`), { id })
    const privateResponse = await privatePosts.handlers.detail(request(`/posts/${id}`, { [SESSION_HEADER]: "ok" }), { id })
    expect(publicResponse.status).toBe(privateResponse.status)
    const expected = await privateResponse.json() as Record<string, unknown>
    expect(await publicResponse.json()).toEqual(privateResponse.status === 200 ? pickProjected(expected) : expected)
  }, { runs: 50, describe: (id) => id })
  await forAllAsync(`real-database public read hidden field refusal (${label})`, (rng) => ({ field: rng.pick(["secret", "status", "tenantId", "deletedAt", "version"]), kind: rng.pick(["filter", "sort", "fields"] as const) }), async ({ field, kind }) => {
    const params = new URLSearchParams({ pageSize: "5" })
    if (kind === "filter") params.set("filters", JSON.stringify({ logic: "AND", conditions: [{ field, operator: "eq", value: "x" }] }))
    if (kind === "sort") params.set("sorting", JSON.stringify([{ id: field }]))
    if (kind === "fields") params.set("fields", `id,${field}`)
    const response = await posts.handlers.list(request(`/posts?${params}`))
    expect(response.status).toBe(400)
    expect(JSON.stringify(await response.json())).not.toMatch(/post-secret|author-secret/)
  }, { runs: 50, describe: ({ field, kind }) => `${kind} ${field}` })
}
