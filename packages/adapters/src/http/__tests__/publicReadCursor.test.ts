import { afterEach, describe, expect, it, vi } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { createRotatingCursorIntegrity, type CursorIntegrityPort } from "@xonava/core/query"
import { hmacSha256 } from "@xonava/core/serialization"
import type { PersistenceProvider } from "@xonava/core/persistence"
import { app, body, cursorIntegrity, SESSION_HEADER } from "./publicReadFixture"

const keyed = (secret: string): CursorIntegrityPort => {
  const key = new TextEncoder().encode(secret)
  return {
    sign: async (payload) => hmacSha256(key, payload),
    verify: async (payload, signature) => { const expected = hmacSha256(key, payload); return expected.length === signature.length && expected.every((byte, index) => byte === signature[index]) },
  }
}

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
const pageInfoOf = async (response: Response): Promise<{ startCursor: string; endCursor: string; hasNextPage: boolean }> => {
  const text = await response.text()
  expect(response.status, text).toBe(200)
  return (JSON.parse(text) as { pageInfo: { startCursor: string; endCursor: string; hasNextPage: boolean } }).pageInfo
}
const HIDDEN = ["draftNotes", "note-", "internalScore", "tenantId", "deletedAt", "status"]
const SIGNED_AT = Date.parse("2026-09-10T00:00:00.000Z")
const withCursor = (cursor: string, extra = "") => `/articles?limit=5${extra}&cursor=${encodeURIComponent(cursor)}`
const auth = { headers: { [SESSION_HEADER]: "ok" } }

afterEach(() => { vi.useRealTimers() })

describe("public list cursors", () => {
  it("pages through the policy's rows and carries nothing outside the projection", async () => {
    const built = withKeyset(app({ cursors: {} }))
    const first = await built.publicArticles.handlers.list(built.request("/articles?limit=1"))
    const text = await first.clone().text()
    const cursor = await endCursor(first)
    // A cursor is an opaque token; whatever it encodes holds sort values of projected fields only.
    const decoded = Buffer.from(cursor.split(".")[1] ?? cursor, "base64url").toString("utf8")
    for (const needle of HIDDEN) expect(decoded + text).not.toContain(needle)
    const second = await built.publicArticles.handlers.list(built.request(withCursor(cursor)))
    expect(second.status).toBe(200)
    const result = JSON.stringify(await second.json())
    expect(result).toContain("Second")
    for (const needle of HIDDEN) expect(result).not.toContain(needle)
  })

  it("reports pageInfo and no total on a cursor page, and pages backwards with before", async () => {
    const built = withKeyset(app({ cursors: {} }))
    const first = await built.publicArticles.handlers.list(built.request("/articles?limit=1"))
    const json = await first.clone().json() as Record<string, unknown>
    expect(json).not.toHaveProperty("rowCount")
    expect(json.pageInfo).toMatchObject({ kind: "cursor", hasNextPage: expect.any(Boolean), hasPreviousPage: expect.any(Boolean) })
    const info = await pageInfoOf(first)
    const second = await built.publicArticles.handlers.list(built.request(withCursor(info.endCursor)))
    const secondInfo = await pageInfoOf(second)
    const back = await built.publicArticles.handlers.list(built.request(`/articles?limit=5&before=${encodeURIComponent(secondInfo.startCursor)}`))
    expect(back.status).toBe(200)
    expect(JSON.stringify(await back.json())).toContain("First")
  })

  it("never accepts a cursor sorted by a hidden field, and issues none for one", async () => {
    const built = withKeyset(app({ cursors: {} }))
    for (const sorting of ["draftNotes", "internalScore", "status"]) {
      const response = await built.publicArticles.handlers.list(built.request(`/articles?limit=1&sorting=${encodeURIComponent(JSON.stringify([{ id: sorting }]))}`))
      expect(response.status, sorting).toBe(400)
    }
  })

  it("refuses a hidden field in `fields`, and an ordering that does not end with a unique field", async () => {
    const built = withKeyset(app({ cursors: {} }))
    expect((await built.publicArticles.handlers.list(built.request("/articles?limit=1&fields=id,draftNotes"))).status).toBe(400)
    const byTitle = encodeURIComponent(JSON.stringify([{ id: "title" }]))
    expect((await built.publicArticles.handlers.list(built.request(`/articles?limit=1&sorting=${byTitle}`))).status).toBe(400)
    const byTitleThenId = encodeURIComponent(JSON.stringify([{ id: "title" }, { id: "id" }]))
    expect((await built.publicArticles.handlers.list(built.request(`/articles?limit=1&sorting=${byTitleThenId}`))).status).toBe(200)
  })

  it("refuses a public cursor on an authenticated route and an authenticated cursor on a public one", async () => {
    const built = withKeyset(app({ twin: true, cursors: {} }))
    const publicCursor = await endCursor(await built.publicArticles.handlers.list(built.request("/articles?limit=1")))
    const privateCursor = await endCursor(await built.privateArticles!.handlers.list(built.request("/articles?limit=1", auth)))
    expect((await built.privateArticles!.handlers.list(built.request(withCursor(publicCursor), auth))).status).toBe(400)
    expect((await built.publicArticles.handlers.list(built.request(withCursor(privateCursor)))).status).toBe(400)
    // and each cursor still works where it was issued
    expect((await built.publicArticles.handlers.list(built.request(withCursor(publicCursor)))).status).toBe(200)
    expect((await built.privateArticles!.handlers.list(built.request(withCursor(privateCursor), auth))).status).toBe(200)
  })

  it("keeps the two exposures apart even when both read under the same policy", async () => {
    // The authenticated twin reads published rows only, like the public route: only the route binding tells the cursors apart.
    const built = withKeyset(app({ twin: true, twinPolicy: "published", cursors: {} }))
    const publicCursor = await endCursor(await built.publicArticles.handlers.list(built.request("/articles?limit=1")))
    const privateCursor = await endCursor(await built.privateArticles!.handlers.list(built.request("/articles?limit=1", auth)))
    expect((await built.privateArticles!.handlers.list(built.request(withCursor(publicCursor), auth))).status).toBe(400)
    expect((await built.publicArticles.handlers.list(built.request(withCursor(privateCursor)))).status).toBe(400)
    // The route binding alone tells them apart, whatever the security context hashes to.
    const payloadOf = (cursor: string) => JSON.parse(Buffer.from(cursor.split(".")[1]!, "base64url").toString("utf8")) as { routeHash: string; scopeHash: string }
    expect(payloadOf(publicCursor).routeHash).not.toBe(payloadOf(privateCursor).routeHash)
  })

  it("refuses a cursor issued for another tenant scope", async () => {
    const one = withKeyset(app({ cursors: {}, resolvedScope: { kind: "tenant", tenantId: "t1" } }))
    const two = withKeyset(app({ cursors: {}, resolvedScope: { kind: "tenant", tenantId: "t2" } }))
    const cursor = await endCursor(await one.publicArticles.handlers.list(one.request("/articles?limit=1")))
    expect((await two.publicArticles.handlers.list(two.request(withCursor(cursor)))).status).toBe(400)
  })

  it("refuses a cursor from another public route, another sort order, other filters or another projection", async () => {
    const built = withKeyset(app({ cursors: {} }))
    const cursor = await endCursor(await built.publicArticles.handlers.list(built.request("/articles?limit=1")))
    expect((await built.publicAuthors.handlers.list(built.request(`/authors?limit=5&cursor=${encodeURIComponent(cursor)}`))).status).toBe(400)
    const filtered = `filters=${encodeURIComponent(JSON.stringify({ logic: "AND", conditions: [{ field: "title", operator: "eq", value: "Second" }] }))}`
    expect((await built.publicArticles.handlers.list(built.request(withCursor(cursor, `&${filtered}`)))).status).toBe(400)
    const desc = encodeURIComponent(JSON.stringify([{ id: "id", desc: true }]))
    expect((await built.publicArticles.handlers.list(built.request(withCursor(cursor, `&sorting=${desc}`)))).status).toBe(400)
    expect((await built.publicArticles.handlers.list(built.request(withCursor(cursor, "&fields=id,title")))).status).toBe(400)
  })

  it("refuses a tampered, truncated, forged or foreign-key cursor", async () => {
    const built = withKeyset(app({ cursors: {} }))
    const cursor = await endCursor(await built.publicArticles.handlers.list(built.request("/articles?limit=1")))
    const [prefix, payload, signature] = cursor.split(".")
    const swapped = JSON.parse(Buffer.from(payload!, "base64url").toString("utf8")) as Record<string, unknown>
    const edited = Buffer.from(JSON.stringify({ ...swapped, values: ["r0"] })).toString("base64url")
    const flipped = cursor.slice(0, -2) + (cursor.endsWith("AA") ? "BB" : "AA")
    const body64 = Buffer.from(JSON.stringify({ format: "framework.cursor", version: 1, direction: "after", values: ["r0"] })).toString("base64url")
    // A payload that is validly signed, but by a key the server does not hold.
    const foreign = await (async () => {
      const bytes = Buffer.from(payload!, "base64url")
      const sig = Buffer.from(await keyed("another-key").sign(new Uint8Array(bytes))).toString("base64url")
      return `${prefix}.${payload}.${sig}`
    })()
    const bad = [flipped, cursor.slice(0, cursor.length >> 1), "not-a-cursor", body64, `${body64}.AAAA`, `${prefix}.${edited}.${signature}`, foreign, `${cursor}.extra`, `v2.${payload}.${signature}`, "."]
    for (const candidate of bad) {
      const response = await built.publicArticles.handlers.list(built.request(withCursor(candidate)))
      expect(response.status, candidate).toBe(400)
      const text = JSON.stringify(await body(response))
      for (const needle of HIDDEN) expect(text).not.toContain(needle)
      expect(text).not.toContain("r0")
    }
  })

  it("refuses a cursor in the wrong direction", async () => {
    const built = withKeyset(app({ cursors: {} }))
    const info = await pageInfoOf(await built.publicArticles.handlers.list(built.request("/articles?limit=1")))
    expect((await built.publicArticles.handlers.list(built.request(withCursor(info.startCursor)))).status).toBe(400)
    expect((await built.publicArticles.handlers.list(built.request(`/articles?limit=5&before=${encodeURIComponent(info.endCursor)}`))).status).toBe(400)
    expect((await built.publicArticles.handlers.list(built.request(`/articles?limit=5&before=${encodeURIComponent(info.startCursor)}&cursor=${encodeURIComponent(info.endCursor)}`))).status).toBe(400)
  })

  it("keeps the public page-size limit on cursor pages", async () => {
    const built = withKeyset(app({ cursors: {} }))
    expect((await built.publicArticles.handlers.list(built.request("/articles?limit=6"))).status).toBe(400)
    expect((await built.publicArticles.handlers.list(built.request("/articles?limit=5"))).status).toBe(200)
    expect((await built.publicArticles.handlers.list(built.request("/articles?pageSize=6"))).status).toBe(400)
    expect((await built.publicArticles.handlers.list(built.request("/articles?pageSize=1"))).status).toBe(400)
  })

  it("refuses offset parameters with a cursor, and cursor parameters on an offset route", async () => {
    const cursorApp = withKeyset(app({ cursors: {} }))
    const cursor = await endCursor(await cursorApp.publicArticles.handlers.list(cursorApp.request("/articles?limit=1")))
    expect((await cursorApp.publicArticles.handlers.list(cursorApp.request(withCursor(cursor, "&page=2")))).status).toBe(400)
    // CRUD() refuses offset parameters outright on a cursor route, so a deep offset cannot be scanned.
    for (const query of ["page=2", "pageSize=1", "page=1&pageSize=1", "page=1000&limit=1"]) {
      const response = await cursorApp.publicArticles.handlers.list(cursorApp.request(`/articles?${query}`))
      expect(response.status, query).toBe(400)
    }
    const authApp = withKeyset(app({ twin: true, cursors: {} }))
    expect((await authApp.privateArticles!.handlers.list(authApp.request("/articles?pageSize=1", auth))).status).toBe(400)
    const offsetApp = app()
    expect((await offsetApp.publicArticles.handlers.list(offsetApp.request(withCursor(cursor)))).status).toBe(400)
    expect((await offsetApp.publicArticles.handlers.list(offsetApp.request("/articles?limit=1"))).status).toBe(400)
    expect((await offsetApp.publicArticles.handlers.list(offsetApp.request("/articles?page=1&pageSize=1"))).status).toBe(200)
  })

  it("counts every cursor page against the route's rate limit of the client", async () => {
    const built = withKeyset(app({ cursors: {} }))
    const headers = { "x-client-ip": "198.51.100.7" }
    const statuses: number[] = []
    let cursor: string | undefined
    for (let index = 0; index < 4; index += 1) {
      const response = await built.publicArticles.handlers.list(built.request(cursor === undefined ? "/articles?limit=1" : withCursor(cursor, ""), { headers }))
      statuses.push(response.status)
      if (response.status === 200) cursor = (await response.json() as { pageInfo: { endCursor: string } }).pageInfo.endCursor
    }
    expect(statuses).toEqual([200, 200, 200, 429])
  })

  it("caches a page per cursor and never across exposures", async () => {
    const built = withKeyset(app({ twin: true, twinPolicy: "published", cache: true, cursors: {} }))
    const firstPublic = await built.publicArticles.handlers.list(built.request("/articles?limit=1"))
    const firstInfo = await pageInfoOf(firstPublic.clone())
    const again = await built.publicArticles.handlers.list(built.request("/articles?limit=1"))
    expect(await again.json()).toEqual(await firstPublic.json())
    const second = await built.publicArticles.handlers.list(built.request(withCursor(firstInfo.endCursor)))
    const secondText = JSON.stringify(await second.json())
    expect(secondText).toContain("Second")
    expect(secondText).not.toContain("First")
    // The authenticated twin never reads what the public route cached: it still refuses the public cursor.
    expect((await built.privateArticles!.handlers.list(built.request(withCursor(firstInfo.endCursor), auth))).status).toBe(400)
  })

  describe("cursorTtlMs", () => {
    it("accepts a cursor until it expires and refuses it after", async () => {
      vi.useFakeTimers({ toFake: ["Date"] })
      vi.setSystemTime(SIGNED_AT)
      const built = withKeyset(app({ cursors: { cursorTtlMs: 1000 } }))
      const cursor = await endCursor(await built.publicArticles.handlers.list(built.request("/articles?limit=1")))
      vi.setSystemTime(SIGNED_AT + 999)
      expect((await built.publicArticles.handlers.list(built.request(withCursor(cursor)))).status).toBe(200)
      vi.setSystemTime(SIGNED_AT + 1000)
      const expired = await built.publicArticles.handlers.list(built.request(withCursor(cursor)))
      expect(expired.status).toBe(400)
      expect(JSON.stringify(await expired.json())).toContain("restart from the first page")
    })

    it("refuses a cursor that carries no expiry once a lifetime is configured", async () => {
      const issuer = withKeyset(app({ cursors: {} }))
      const cursor = await endCursor(await issuer.publicArticles.handlers.list(issuer.request("/articles?limit=1")))
      const ttl = withKeyset(app({ cursors: { cursorTtlMs: 1000 } }))
      expect((await ttl.publicArticles.handlers.list(ttl.request(withCursor(cursor)))).status).toBe(400)
    })
  })

  describe("cursor integrity", () => {
    it("accepts a cursor signed with a rotated-out key until it is retired", async () => {
      const oldKey = keyed("old-key"); const newKey = keyed("new-key")
      const before = withKeyset(app({ cursors: {}, integrity: oldKey }))
      const cursor = await endCursor(await before.publicArticles.handlers.list(before.request("/articles?limit=1")))
      const rotated = withKeyset(app({ cursors: {}, integrity: createRotatingCursorIntegrity(newKey, [oldKey]) }))
      expect((await rotated.publicArticles.handlers.list(rotated.request(withCursor(cursor)))).status).toBe(200)
      const retired = withKeyset(app({ cursors: {}, integrity: newKey }))
      expect((await retired.publicArticles.handlers.list(retired.request(withCursor(cursor)))).status).toBe(400)
    })

    it("refuses to build a cursor entity without an integrity port", () => {
      expect(() => app({ cursors: {}, integrity: null })).toThrow(ConfigurationError)
      expect(() => app({ cursors: {}, integrity: null })).toThrow(/cursorIntegrity/)
      expect(() => app({ integrity: null })).not.toThrow()
    })
  })

  it("the fixture's default integrity signs and verifies", async () => {
    const payload = new TextEncoder().encode("x")
    expect(await cursorIntegrity.verify(payload, await cursorIntegrity.sign(payload))).toBe(true)
    expect(await cursorIntegrity.verify(payload, new Uint8Array(32))).toBe(false)
  })
})
