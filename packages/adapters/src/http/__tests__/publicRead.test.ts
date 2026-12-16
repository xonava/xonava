import { describe, expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { app, body, entities, SESSION_HEADER, TENANT } from "./publicReadFixture"

const HIDDEN = ["draftNotes", "note-1", "note-2", "note-3", "note-4", "internalScore", "status", "tenantId", "version", "deletedAt", "email", "hal@example.test", "ann@example.test"]
const leaks = (value: unknown): string[] => HIDDEN.filter((needle) => JSON.stringify(value).includes(needle))
const filters = (...conditions: Array<Record<string, unknown>>) => `filters=${encodeURIComponent(JSON.stringify({ logic: "AND", conditions }))}`

describe("public list", () => {
  it("serves anonymous callers the policy's rows and the declared projection, nothing else", async () => {
    const { publicArticles, request } = app()
    const response = await publicArticles.handlers.list(request("/articles?pageSize=5"))
    expect(response.status).toBe(200)
    const result = await body(response)
    expect(result.rows).toEqual([
      { id: "r1", title: "First", body: "body-1", authorId: "a1" },
      { id: "r2", title: "Second", body: "body-2", authorId: "a1" },
    ])
    // The draft, the soft-deleted row and the other tenant's row are not counted either.
    expect(result.rowCount).toBe(2)
    expect(leaks(result)).toEqual([])
  })

  it("never reads a session on a public route, so credentials cannot widen the answer", async () => {
    const { publicArticles, request } = app()
    const anonymous = await body(await publicArticles.handlers.list(request("/articles")))
    const withSession = await publicArticles.handlers.list(request("/articles", { headers: { [SESSION_HEADER]: "ok", authorization: "Bearer x", cookie: "sid=1" } }))
    expect(withSession.status).toBe(200)
    expect(await body(withSession)).toEqual(anonymous)
    expect(publicArticles.normalization.sessionReads).toBe(0)
    const detail = await publicArticles.handlers.detail(request("/articles/r1", { headers: { [SESSION_HEADER]: "ok" } }), { id: "r1" })
    expect(await body(detail)).toEqual({ id: "r1", title: "First", body: "body-1", authorId: "a1" })
    expect(publicArticles.normalization.sessionReads).toBe(0)
  })

  it("shows an authenticated caller of the same entity more, on its own route", async () => {
    const { privateArticles, request } = app({ twin: true })
    const result = await body(await privateArticles!.handlers.list(request("/articles", { headers: { [SESSION_HEADER]: "ok" } })))
    expect(result.rows[0]).toMatchObject({ draftNotes: "note-1", status: "published" })
    expect(privateArticles!.normalization.sessionReads).toBe(1)
  })

  it("refuses to filter, search, sort or project by a field outside the projection, whatever the entity allows", async () => {
    const { publicArticles, request } = app()
    const list = (query: string) => publicArticles.handlers.list(request(`/articles?${query}`))
    for (const query of [
      filters({ field: "draftNotes", operator: "eq", value: "note-1" }),
      filters({ field: "internalScore", operator: "gt", value: 0 }),
      filters({ field: "status", operator: "eq", value: "draft" }),
      filters({ field: "status", operator: "eq", value: "published" }),
      filters({ field: "tenantId", operator: "eq", value: "t2" }),
      `sorting=${encodeURIComponent(JSON.stringify([{ id: "draftNotes" }]))}`,
      `sorting=${encodeURIComponent(JSON.stringify([{ id: "internalScore", desc: true }]))}`,
      "fields=draftNotes",
      "fields=id,internalScore",
      "fields=status",
      "fields=nonexistent",
    ]) {
      const response = await list(query)
      expect(response.status, query).toBe(400)
      const result = await body(response)
      expect(leaks(result), query).toEqual([])
      expect(result.code).toBe("VALIDATION_ERROR")
    }
    // The same for a hidden field and for one that does not exist: no oracle.
    const hidden = await body(await list("fields=draftNotes"))
    const missing = await body(await list("fields=nonexistent"))
    expect(hidden).toEqual(missing)
  })

  it("does not let search reach a hidden column", async () => {
    const { publicArticles, request } = app()
    const search = async (text: string) => body(await publicArticles.handlers.list(request(`/articles?filters=${encodeURIComponent(JSON.stringify({ search: text }))}`)))
    // `note-1` appears only in the hidden draftNotes column: a search that reached it would return row r1.
    expect((await search("note-1")).rows).toEqual([])
    expect((await search("First")).rows.map((row: { id: string }) => row.id)).toEqual(["r1"])
  })

  it("filters and sorts by projected fields", async () => {
    const { publicArticles, request } = app()
    const result = await body(await publicArticles.handlers.list(request(`/articles?${filters({ field: "title", operator: "eq", value: "Second" })}&fields=id,title`)))
    expect(result.rows).toEqual([{ id: "r2", title: "Second" }])
    const sorted = await body(await publicArticles.handlers.list(request(`/articles?sorting=${encodeURIComponent(JSON.stringify([{ id: "title", desc: true }]))}`)))
    expect(sorted.rows.map((row: { id: string }) => row.id)).toEqual(["r2", "r1"])
  })

  it("bounds the work an anonymous caller may ask for", async () => {
    const { publicArticles, request } = app()
    const list = (query: string) => publicArticles.handlers.list(request(`/articles?${query}`))
    expect((await list("pageSize=6")).status).toBe(400)
    expect((await list("pageSize=5&page=12")).status).toBe(400)
    expect((await list("sorting=" + encodeURIComponent(JSON.stringify([{ id: "id" }, { id: "title" }, { id: "body" }])))).status).toBe(400)
    const many = Array.from({ length: 11 }, () => ({ field: "title", operator: "eq", value: "x" }))
    expect((await list(filters(...many))).status).toBe(400)
    // The default page size never exceeds the limit either.
    expect((await body(await list(""))).pageSize).toBe(5)
  })

  it("answers 404 for a draft, a soft-deleted row, another tenant's row and a missing row alike", async () => {
    const { publicArticles, request } = app()
    const detail = async (id: string) => {
      const response = await publicArticles.handlers.detail(request(`/articles/${id}`), { id })
      return { status: response.status, body: await body(response) }
    }
    const answers = await Promise.all(["r3", "r4", "rx", "missing"].map(detail))
    for (const answer of answers) expect(answer.status).toBe(404)
    expect(new Set(answers.map((answer) => JSON.stringify(answer.body.error))).size).toBe(1)
    expect((await detail("r1")).body).toEqual({ id: "r1", title: "First", body: "body-1", authorId: "a1" })
  })
})

describe("public includes", () => {
  it("includes a relation only through the target's own public policies and projection", async () => {
    const { publicArticles, request } = app()
    const result = await body(await publicArticles.handlers.list(request("/articles?include=author")))
    // r1 and r2 are Ann's (listed); the hidden author of r3/r4 never appears.
    expect(result.rows.map((row: { author: unknown }) => row.author)).toEqual([{ id: "a1", name: "Ann" }, { id: "a1", name: "Ann" }])
    expect(leaks(result)).toEqual([])
    const detail = await body(await publicArticles.handlers.detail(request("/articles/r1?include=author"), { id: "r1" }))
    expect(detail.author).toEqual({ id: "a1", name: "Ann" })
  })

  it("answers null for a to-one relation the anonymous caller may not read", async () => {
    const tables = { ...(await import("./publicReadFixture")).seed() }
    tables.pub_article = tables.pub_article!.map((row) => (row.id === "r2" ? { ...row, authorId: "a2" } : row))
    const { publicArticles, request } = app({ tables })
    const result = await body(await publicArticles.handlers.list(request("/articles?include=author")))
    expect(result.rows.map((row: { id: string; author: unknown }) => [row.id, row.author])).toEqual([["r1", { id: "a1", name: "Ann" }], ["r2", null]])
    expect(JSON.stringify(result)).not.toContain("Hal")
  })

  it("refuses at startup an include of an entity that declares no public read", () => {
    const graph = entities({ authorPublic: false })
    expect(() => app({ graph })).toThrow(new ConfigurationError('Entity "pub_article" public list route includes "author", which reads entity "pub_author"; that entity declares no public detail read, so a public route cannot include it. Fix: declare publicRead.detail on "pub_author" or remove "author" from the includes.'))
  })

  it("refuses when the entity is defined a public projection that omits the key of an included relation", () => {
    const base = entities()
    expect(() => entities({ articlePublic: { list: { ...base.article.publicRead!.list!, fields: ["id", "title"] } } })).toThrow(/publicRead.list.fields must list "authorId", the key of the included relation "author"/)
  })

  it("allows a plain public route to include nothing", async () => {
    const { publicAuthors, request } = app()
    expect((await publicAuthors.handlers.list(request("/authors?include=books"))).status).toBe(400)
  })
})

describe("rate limits", () => {
  it("limits anonymous reads per client and counts every client apart", async () => {
    const { publicArticles, request } = app()
    const as = (ip: string) => request("/articles", { headers: { "x-client-ip": ip } })
    for (let call = 0; call < 3; call += 1) expect((await publicArticles.handlers.list(as("198.51.100.1"))).status).toBe(200)
    const limited = await publicArticles.handlers.list(as("198.51.100.1"))
    expect(limited.status).toBe(429)
    expect((await publicArticles.handlers.list(as("198.51.100.2"))).status).toBe(200)
    // The detail route has its own bucket.
    expect((await publicArticles.handlers.detail(request("/articles/r1", { headers: { "x-client-ip": "198.51.100.1" } }), { id: "r1" })).status).toBe(200)
  })

  it("refuses a request whose client cannot be identified, instead of limiting everyone together", async () => {
    const { publicArticles } = app({ resolveClientIp: () => undefined })
    const response = await publicArticles.handlers.list(new Request("https://example.test/articles"))
    expect(response.status).toBe(403)
  })

  it("refuses to build a public route without a way to identify the client", () => {
    expect(() => app({ resolveClientIp: null })).toThrow(/no resolveClientIp is configured/)
  })
})

describe("cache", () => {
  it("never serves an authenticated result to an anonymous caller, or the other way round", async () => {
    const { publicArticles, privateArticles, request } = app({ twin: true, cache: true })
    const session = { [SESSION_HEADER]: "ok" }
    const own = await body(await privateArticles!.handlers.list(request("/articles", { headers: session })))
    expect(own.rows[0]).toHaveProperty("draftNotes")
    const anonymous = await body(await publicArticles.handlers.list(request("/articles")))
    expect(leaks(anonymous)).toEqual([])
    const again = await body(await privateArticles!.handlers.list(request("/articles", { headers: session })))
    expect(again.rows[0]).toHaveProperty("draftNotes")
    const detailOwn = await body(await privateArticles!.handlers.detail(request("/articles/r1", { headers: session }), { id: "r1" }))
    expect(detailOwn).toHaveProperty("draftNotes")
    expect(await body(await publicArticles.handlers.detail(request("/articles/r1"), { id: "r1" }))).toEqual({ id: "r1", title: "First", body: "body-1", authorId: "a1" })
  })

  it("caches an anonymous read under its own key and serves it to the next anonymous caller", async () => {
    const { publicArticles, store, request } = app({ cache: true })
    await publicArticles.handlers.list(request("/articles", { headers: { "x-client-ip": "198.51.100.9" } }))
    const reads = store.calls.filter((call) => call.entity === "pub_article").length
    await publicArticles.handlers.list(request("/articles", { headers: { "x-client-ip": "198.51.100.10" } }))
    expect(store.calls.filter((call) => call.entity === "pub_article").length).toBe(reads)
  })
})

describe("read consistency", () => {
  it("accepts no consistency class on a public route unless the entity declares one for it", async () => {
    const { publicArticles, request } = app()
    for (const query of ["consistency=strong", "consistency=eventual", "consistency=bounded-stale&maxLagMs=1000"]) {
      expect((await publicArticles.handlers.list(request(`/articles?${query}`))).status, query).toBe(400)
      expect((await publicArticles.handlers.detail(request(`/articles/r1?${query}`), { id: "r1" })).status, query).toBe(400)
    }
  })

  it("accepts a class the entity declares", async () => {
    const graph = entities({ articleOverrides: { readConsistency: { list: { allow: ["eventual"] } } } })
    const { publicArticles, request } = app({ graph })
    expect((await publicArticles.handlers.list(request("/articles?consistency=eventual"))).status).toBe(200)
    expect((await publicArticles.handlers.list(request("/articles?consistency=strong"))).status).toBe(400)
    // The detail route declares nothing, so it still accepts none.
    expect((await publicArticles.handlers.detail(request("/articles/r1?consistency=eventual"), { id: "r1" })).status).toBe(400)
  })
})

describe("scope", () => {
  it("scopes a tenant entity to the tenant the route resolved, never to one the request names", async () => {
    const { publicArticles, request } = app({ resolvedScope: { kind: "tenant", tenantId: "t2" } })
    const result = await body(await publicArticles.handlers.list(request(`/articles?tenantId=${TENANT}&filters=${encodeURIComponent(JSON.stringify({ tenantId: TENANT }))}`)))
    expect(result.rows.map((row: { id: string }) => row.id)).toEqual(["rx"])
  })

  it("refuses a public route of a tenant entity that may resolve any other kind of scope", () => {
    expect(() => app({ kinds: ["tenant", "platform"] })).toThrow(/may resolve a tenant or platform scope and the entity is tenant-scoped/)
    expect(() => app({ kinds: ["platform"], resolvedScope: { kind: "platform", platformKey: "p" } })).toThrow(/may resolve a platform scope and the entity is tenant-scoped/)
  })
})

describe("routes that cannot be public", () => {
  it("refuses a list or detail route of an entity that declares no public read", () => {
    const graph = entities({ articlePublic: false, authorPublic: false })
    expect(() => app({ graph })).toThrow(/is bound to a public route, but the entity declares no public list read \(publicRead.list\)/)
  })

  it("refuses only the route the entity does not declare", () => {
    const graph = entities({ articlePublic: { detail: undefined as never } })
    expect(() => app({ graph })).toThrow(/is bound to a public route, but the entity declares no public detail read \(publicRead.detail\)/)
  })
})
