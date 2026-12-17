import { describe, expect, it, vi } from "vitest"
import { hmacSha256 } from "@xonava/core/serialization"
import type { CursorIntegrityPort } from "@xonava/core/query"
import type { PersistenceProvider } from "@xonava/core/persistence"

const key = new TextEncoder().encode("public-cursor-test-key")
const integrity: CursorIntegrityPort = {
  sign: async (payload) => hmacSha256(key, payload),
  verify: async (payload, signature) => { const expected = hmacSha256(key, payload); return expected.length === signature.length && expected.every((byte, index) => byte === signature[index]) },
}

// The CRUD() runtime does not configure pagination; the handlers take it from their options, so the test injects it there.
vi.mock("../createCrudHandlers", async (importOriginal) => {
  const original = await importOriginal<typeof import("../createCrudHandlers")>()
  return { ...original, createCrudHandlersInternal: (options: Record<string, unknown>) => original.createCrudHandlersInternal({ ...options, pagination: { strategy: "cursor", integrity, uniqueFields: ["id"] } } as never) }
})

const { app, body, SESSION_HEADER } = await import("./publicReadFixture")

/** A keyset-capable view of the in-memory store: only the cursor query shape the list handler issues. */
function withKeyset<T extends ReturnType<typeof app>>(built: T): T {
  const persistence = built.store.persistence as unknown as { repository: PersistenceProvider["repository"] }
  const inner = persistence.repository.bind(persistence)
  persistence.repository = ((entity: never) => {
    const repo = inner(entity) as { findMany: (query: never) => Promise<{ rows: Array<Record<string, unknown>> }> }
    return new Proxy(repo, {
      get(target, name) {
        if (name !== "findMany") return Reflect.get(target, name) as unknown
        return async (query: { pagination?: { kind: string; direction?: string; values?: unknown[]; limit?: number }; sort?: Array<{ field: string; direction: string }> }) => {
          if (query.pagination?.kind !== "cursor") return target.findMany(query as never)
          const { rows } = await target.findMany({ ...query, pagination: { kind: "offset", page: 1, pageSize: 100 } } as never)
          const field = query.sort?.[0]?.field ?? "id"
          const values = query.pagination.values
          const after = query.pagination.direction !== "before"
          const filtered = values === undefined ? rows : rows.filter((row) => (after ? String(row[field]) > String(values[0]) : String(row[field]) < String(values[0])))
          const limit = query.pagination.limit ?? 10
          const page = after ? filtered.slice(0, limit) : filtered.slice(-limit)
          return { rows: page, pageInfo: { kind: "cursor", hasNextPage: after ? filtered.length > limit : true, hasPreviousPage: !after || values !== undefined }, page: 1, pageSize: limit }
        }
      },
    })
  }) as never
  return built
}

const endCursor = async (response: Response): Promise<string> => {
  const text = await response.text()
  expect(response.status, text).toBe(200)
  const cursor = (JSON.parse(text) as { pageInfo?: { endCursor?: string } }).pageInfo?.endCursor
  expect(cursor).toBeTypeOf("string")
  return cursor!
}
const HIDDEN = ["draftNotes", "note-", "internalScore", "tenantId", "deletedAt", "status"]

describe("public list cursors", () => {
  it("pages through the policy's rows and carries nothing outside the projection", async () => {
    const built = withKeyset(app())
    const first = await built.publicArticles.handlers.list(built.request("/articles?limit=1"))
    const text = await first.clone().text()
    const cursor = await endCursor(first)
    // A cursor is an opaque token; whatever it encodes holds sort values of projected fields only.
    const decoded = Buffer.from(cursor.split(".")[0] ?? cursor, "base64url").toString("utf8")
    for (const needle of HIDDEN) expect(decoded + text).not.toContain(needle)
    const second = await built.publicArticles.handlers.list(built.request(`/articles?limit=5&cursor=${encodeURIComponent(cursor)}`))
    expect(second.status).toBe(200)
    const result = JSON.stringify(await second.json())
    expect(result).toContain("Second")
    for (const needle of HIDDEN) expect(result).not.toContain(needle)
  })

  it("never accepts a cursor sorted by a hidden field, and issues none for one", async () => {
    const built = withKeyset(app())
    for (const sorting of ["draftNotes", "internalScore", "status"]) {
      const response = await built.publicArticles.handlers.list(built.request(`/articles?limit=1&sorting=${encodeURIComponent(JSON.stringify([{ id: sorting }]))}`))
      expect(response.status, sorting).toBe(400)
    }
  })

  it("refuses a public cursor on an authenticated route and an authenticated cursor on a public one", async () => {
    const built = withKeyset(app({ twin: true }))
    const publicCursor = await endCursor(await built.publicArticles.handlers.list(built.request("/articles?limit=1")))
    const privateCursor = await endCursor(await built.privateArticles!.handlers.list(built.request("/articles?limit=1", { headers: { [SESSION_HEADER]: "ok" } })))
    const onPrivate = await built.privateArticles!.handlers.list(built.request(`/articles?limit=5&cursor=${encodeURIComponent(publicCursor)}`, { headers: { [SESSION_HEADER]: "ok" } }))
    expect(onPrivate.status).toBe(400)
    const onPublic = await built.publicArticles.handlers.list(built.request(`/articles?limit=5&cursor=${encodeURIComponent(privateCursor)}`))
    expect(onPublic.status).toBe(400)
    // and each cursor still works where it was issued
    expect((await built.publicArticles.handlers.list(built.request(`/articles?limit=5&cursor=${encodeURIComponent(publicCursor)}`))).status).toBe(200)
    expect((await built.privateArticles!.handlers.list(built.request(`/articles?limit=5&cursor=${encodeURIComponent(privateCursor)}`, { headers: { [SESSION_HEADER]: "ok" } }))).status).toBe(200)
  })

  it("refuses a cursor issued for another tenant scope", async () => {
    const one = withKeyset(app({ resolvedScope: { kind: "tenant", tenantId: "t1" } }))
    const two = withKeyset(app({ resolvedScope: { kind: "tenant", tenantId: "t2" } }))
    const cursor = await endCursor(await one.publicArticles.handlers.list(one.request("/articles?limit=1")))
    expect((await two.publicArticles.handlers.list(two.request(`/articles?limit=5&cursor=${encodeURIComponent(cursor)}`))).status).toBe(400)
  })

  it("refuses a cursor from another public route (different projection or policy)", async () => {
    const built = withKeyset(app())
    const cursor = await endCursor(await built.publicArticles.handlers.list(built.request("/articles?limit=1")))
    expect((await built.publicAuthors.handlers.list(built.request(`/authors?limit=5&cursor=${encodeURIComponent(cursor)}`))).status).toBe(400)
    const filtered = `filters=${encodeURIComponent(JSON.stringify({ logic: "AND", conditions: [{ field: "title", operator: "eq", value: "Second" }] }))}`
    expect((await built.publicArticles.handlers.list(built.request(`/articles?limit=5&${filtered}&cursor=${encodeURIComponent(cursor)}`))).status).toBe(400)
  })

  it("refuses a tampered, truncated or foreign cursor", async () => {
    const built = withKeyset(app())
    const cursor = await endCursor(await built.publicArticles.handlers.list(built.request("/articles?limit=1")))
    const flipped = cursor.slice(0, -2) + (cursor.endsWith("AA") ? "BB" : "AA")
    const body64 = Buffer.from(JSON.stringify({ format: "framework.cursor", version: 1, direction: "after", values: ["r0"] })).toString("base64url")
    for (const bad of [flipped, cursor.slice(0, cursor.length >> 1), "not-a-cursor", body64, `${body64}.AAAA`]) {
      const response = await built.publicArticles.handlers.list(built.request(`/articles?limit=5&cursor=${encodeURIComponent(bad)}`))
      expect(response.status, bad).toBe(400)
      const text = JSON.stringify(await body(response))
      for (const needle of HIDDEN) expect(text).not.toContain(needle)
    }
  })

  it("keeps the public page-size limit on cursor pages", async () => {
    const built = withKeyset(app())
    expect((await built.publicArticles.handlers.list(built.request("/articles?limit=6"))).status).toBe(400)
  })
})
