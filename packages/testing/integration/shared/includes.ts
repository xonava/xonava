import { describe, expect, it } from "vitest"
import { defineEntity } from "@xonava/core/entity"
import type { EntityDescriptor, PersistenceProvider } from "@xonava/core/persistence"
import { CRUD } from "../../../adapters/src/http/crud.js"
import { createFetchCrudRouter } from "../../../adapters/src/fetch/index.js"
import { allowAllAbacBundle, allowAllModuleFacts } from "../../../adapters/src/http/__tests__/canonicalRequest.js"
import { binding, normalization, SESSION_HEADER, TENANT } from "./crudOpenApi.js"

type AuthorRow = { id: string; tenantId: string; name: string }
type BookRow = { id: string; tenantId: string; authorId: string; title: string; deletedAt: Date | null; version: number }

export const authorDescriptor: EntityDescriptor<AuthorRow> = { name: "inc_author", primaryKey: "id", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" } } }
export const bookDescriptor: EntityDescriptor<BookRow> = { name: "inc_book", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { id: { type: "string" }, tenantId: { type: "string" }, authorId: { type: "string" }, title: { type: "string" }, deletedAt: { type: "datetime", nullable: true }, version: { type: "number" } } }

const uuid = (suffix: string): string => `00000000-0000-4000-8000-${suffix.padStart(12, "0")}`
const [A1, A2, A3, AX, B1, B2, B3, BX, BD] = [uuid("a1"), uuid("a2"), uuid("a3"), uuid("a4"), uuid("b1"), uuid("b2"), uuid("b3"), uuid("b4"), uuid("b5")] as [string, string, string, string, string, string, string, string, string]
export const OTHER_TENANT = "tenant-2"
/** Authors a1..a3 and their books for the tenant under test, plus a foreign tenant's author and a book that points at a1 from another tenant. */
export const includeSeed = {
  authors: [
    { id: A1, tenantId: TENANT, name: "Ann" }, { id: A2, tenantId: TENANT, name: "Bob" }, { id: A3, tenantId: TENANT, name: "Cy" },
    { id: AX, tenantId: OTHER_TENANT, name: "Foreign" },
  ] satisfies AuthorRow[],
  books: [
    { id: B1, tenantId: TENANT, authorId: A1, title: "One", deletedAt: null, version: 1 }, { id: B2, tenantId: TENANT, authorId: A1, title: "Two", deletedAt: null, version: 1 },
    { id: B3, tenantId: TENANT, authorId: A2, title: "Three", deletedAt: null, version: 1 },
    { id: BD, tenantId: TENANT, authorId: A1, title: "Removed", deletedAt: new Date("2026-01-01T00:00:00.000Z"), version: 1 },
    { id: BX, tenantId: OTHER_TENANT, authorId: A1, title: "Foreign book", deletedAt: null, version: 1 },
  ] satisfies BookRow[],
}

export interface IncludeDriver {
  /** A provider whose registry maps the two descriptors to tables that hold {@link includeSeed}. */
  provider(): PersistenceProvider
}

function countingProvider(inner: PersistenceProvider, counts: Map<string, number>): PersistenceProvider {
  return new Proxy(inner, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown
      if (property !== "repository" || typeof value !== "function") return typeof value === "function" ? value.bind(target) : value
      return (entity: EntityDescriptor<unknown>) => {
        const repository = (value as (entity: EntityDescriptor<unknown>) => object).call(target, entity)
        return new Proxy(repository, {
          get(repo, name, repoReceiver) {
            const member = Reflect.get(repo, name, repoReceiver) as unknown
            if (typeof member !== "function") return member
            if (name !== "findMany") return member.bind(repo)
            return (...args: unknown[]) => { counts.set(entity.name, (counts.get(entity.name) ?? 0) + 1); return (member as (...a: unknown[]) => unknown).apply(repo, args) }
          },
        })
      }
    },
  })
}

function buildApp(driver: IncludeDriver, counts: Map<string, number>, limits?: Record<string, number>) {
  const readOnly = { create: false, update: false, delete: false } as const
  const common = { policy: { skipCapabilityCheck: true }, cache: false, audit: false, entityScope: { kind: "tenant" }, routes: readOnly, listDefaults: { sortColumn: "id" }, sortableColumns: ["id"] } as const
  const book: ReturnType<typeof defineEntity> = defineEntity({
    ...common, lifecycle: { kind: "soft-delete", deletedAtField: "deletedAt" }, moduleKey: "inc.books", entity: bookDescriptor,
    relations: { author: { kind: "many-to-one", target: () => author, localKey: "authorId", targetKey: "id" } },
  } as never)
  const author: ReturnType<typeof defineEntity> = defineEntity({
    ...common, moduleKey: "inc.authors", entity: authorDescriptor,
    relations: { books: { kind: "one-to-many", target: () => book, localKey: "id", targetKey: "authorId" } },
    includes: { list: ["books", "books.author"], detail: ["books", "books.author"] },
    ...(limits ? { includeLimits: limits } : {}),
  } as never)
  const authorBindings = Object.freeze({ list: binding("inc.authors", "authors", "list", "/authors", "authenticated"), detail: binding("inc.authors", "authors", "detail", "/authors", "authenticated") })
  const bookBindings = Object.freeze({ list: binding("inc.books", "books", "list", "/books", "authenticated"), detail: binding("inc.books", "books", "detail", "/books", "authenticated") })
  const adapterDeps = { assertValidCsrf: () => undefined, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: ({ moduleKey }: { moduleKey: string }) => allowAllAbacBundle(moduleKey), createIdempotencyPort: () => { throw new Error("no writes") } }
  const base = { adapterDeps, createPersistence: () => countingProvider(driver.provider(), counts), getCacheAdapter: () => Promise.reject(new Error("cache is disabled")), scope: { scope: "tenant" } }
  const mounts = {
    "/authors": CRUD(author as never, { ...base, requestNormalization: normalization(authorBindings as never, "inc.authors") } as never),
    "/books": CRUD(book as never, { ...base, requestNormalization: normalization(bookBindings as never, "inc.books") } as never),
  }
  const router = createFetchCrudRouter(mounts as never)
  return (path: string) => router(new Request(`http://inc.test${path}`, { headers: { [SESSION_HEADER]: "ok" } }))
}

/**
 * `include` on a real database: batched lookups (the number of reads on the included table does not grow with the number of
 * parents), tenant scope on the included table, and the included rows equal what a separate authorized read returns.
 */
export function defineIncludeSuite(label: string, driver: IncludeDriver): void {
  describe(`${label}: authorized includes`, () => {
    const get = async (path: string, limits?: Record<string, number>) => {
      const counts = new Map<string, number>()
      const response = await buildApp(driver, counts, limits)(path)
      return { status: response.status, body: await response.json() as Record<string, unknown>, counts }
    }

    it("includes one-to-many rows of the caller's tenant only, sorted by primary key", async () => {
      const result = await get(`/authors/${A1}?include=books`)
      expect(result.status, JSON.stringify(result.body)).toBe(200)
      expect((result.body.books as BookRow[]).map((row) => row.id)).toEqual([B1, B2])
      expect(JSON.stringify(result.body)).not.toContain("Foreign book")
    })

    it("omits a soft-deleted included row, as the book's own list does", async () => {
      const included = await get(`/authors/${A1}?include=books`)
      expect((included.body.books as BookRow[]).map((row) => row.title)).not.toContain("Removed")
      const separate = await get("/books?pageSize=100")
      expect((separate.body.rows as BookRow[]).map((row) => row.title)).not.toContain("Removed")
    })

    it("batches the included lookups: one read of the included table however many parents", async () => {
      const result = await get("/authors?include=books&pageSize=10")
      expect(result.status).toBe(200)
      const rows = result.body.rows as Array<{ id: string; books: BookRow[] }>
      expect(rows.map((row) => [row.id, row.books.map((book) => book.id)])).toEqual([[A1, [B1, B2]], [A2, [B3]], [A3, []]])
      expect(result.counts.get("inc_book")).toBe(1)
      expect(result.counts.get("inc_author")).toBe(1)
    })

    it("follows a nested path with one read per level, and a to-one relation resolves to the author", async () => {
      const result = await get("/authors?include=books,books.author&pageSize=10")
      expect(result.status).toBe(200)
      const rows = result.body.rows as Array<{ id: string; books: Array<{ id: string; author: AuthorRow | null }> }>
      expect(rows[0]!.books.map((book) => book.author?.id)).toEqual([A1, A1])
      expect(result.counts.get("inc_book")).toBe(1)
      expect(result.counts.get("inc_author")).toBe(2)
    })

    it("returns exactly what separate authorized reads return", async () => {
      const included = await get("/authors?include=books&pageSize=10")
      const separate = await get("/books?pageSize=100")
      const all = separate.body.rows as BookRow[]
      for (const author of included.body.rows as Array<{ id: string; books: BookRow[] }>) {
        expect(author.books).toEqual(all.filter((book) => book.authorId === author.id))
      }
    })

    it("fails closed with 400 when the row budget is exceeded", async () => {
      const result = await get("/authors?include=books&pageSize=10", { maxRows: 2 })
      expect(result.status).toBe(400)
      expect(JSON.stringify(result.body)).not.toContain("One")
    })

    it("refuses an include the route does not allowlist", async () => {
      expect((await get(`/authors/${A1}?include=secrets`)).status).toBe(400)
      expect((await get(`/books/${B1}?include=author`)).status).toBe(400)
    })
  })
}
