import { describe, expect, it } from "vitest"
import type { EntityCacheConfig } from "@xonava/core/entity"
import type { TelemetryEvent } from "@xonava/core/telemetry"
import { InMemoryCacheAdapter } from "../../cache/inMemoryCacheAdapter"
import { projectingMemory, pushdownApp, scenarios, seedDocs, seedPeople, type Row } from "./abacProjectionFixture"
import { httpCrudFixture } from "./httpCrudFixture"
import { app as publicApp } from "./publicReadFixture"

const role = scenarios.find((candidate) => candidate.name === "no field policy")!
const LIST = "/docs?pageSize=5"
const isNonce = (key: string) => key.startsWith("__generation__:\"nonce\":")

/** Records every call the adapter gets, and refuses reads on demand. */
function record(cache: InMemoryCacheAdapter) {
  const calls: { method: string; key: unknown; ttlMs: unknown }[] = []
  const state = { unreadable: false }
  for (const method of ["get", "set", "delete", "has", "clear", "addToTag", "getTagKeys", "deleteTag", "getTagGeneration", "getTagGenerations", "advanceTagGeneration"] as const) {
    const original = (cache as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>)[method]?.bind(cache)
    if (original) Object.assign(cache, { [method]: (...args: unknown[]) => { calls.push({ method, key: args[0], ttlMs: args[2] }); if (method === "get" && state.unreadable) return Promise.reject(new Error("cannot read")); return original(...args) } })
  }
  return { calls, state }
}

function world(cacheChoice: Pick<EntityCacheConfig, "list" | "detail" | "maxEntryBytes">) {
  const tables: Record<string, Row[]> = { pd_doc: (seedDocs as unknown as Row[]).map((row) => ({ ...row })), pd_person: (seedPeople as unknown as Row[]).map((row) => ({ ...row })) }
  const store = projectingMemory(tables)
  const cache = new InMemoryCacheAdapter()
  const { calls, state } = record(cache)
  let reads = 0
  const provider = new Proxy(store.persistence, {
    get: (target, property) => property !== "repository" ? Reflect.get(target, property) as unknown : (entity: never) => new Proxy(target.repository(entity) as object, {
      get: (repository, method) => { const value = Reflect.get(repository, method) as unknown; return typeof value !== "function" ? value : (...args: unknown[]) => { reads++; return (value as (...a: unknown[]) => unknown)(...args) } },
    }),
  })
  const events: TelemetryEvent[] = []
  const app = pushdownApp({ provider: () => provider, scenario: role, cache, cacheChoice, telemetry: { emit: (event: TelemetryEvent) => { events.push(event) } } as never })
  /** One request: its answer, the adapter calls it made and whether it read the database. */
  const read = async (path: string) => {
    calls.length = 0
    const before = reads
    const response = await (path.startsWith("/docs/") ? app.docHandlers.detail(app.get(path), { id: path.split("/")[2]! } as never) : app.docHandlers.list(app.get(path)))
    return { status: response.status, body: await response.text(), calls: [...calls], fresh: reads > before }
  }
  const ttlOfValue = (made: typeof calls) => made.filter((call) => call.method === "set" && !isNonce(String(call.key))).map((call) => call.ttlMs)
  return { cache, tables, read, state, events, ttlOfValue }
}

/** The calls made for the response cache; the rate limit of a public route counts in the same adapter. */
const ofResponses = <T extends { key: unknown }>(calls: readonly T[]): T[] => calls.filter((call) => !String(call.key).startsWith("rate:"))

describe("choosing what is cached, per route", () => {
  it.each([
    { off: "list", offPath: LIST, onPath: "/docs/d01" },
    { off: "detail", offPath: "/docs/d01", onPath: LIST },
  ])("$off: false reads fresh data and never calls the cache; the other route stays cached", async ({ off, offPath, onPath }) => {
    const w = world({ [off]: false })
    for (let pass = 0; pass < 2; pass++) {
      const answer = await w.read(offPath)
      expect(answer).toMatchObject({ status: 200, calls: [], fresh: true })
      expect(answer.body).toContain('"d01"')
    }
    // A change that no invalidation announced is seen at once.
    w.tables.pd_doc!.find((row) => row.id === "d01")!.title = "Changed silently"
    expect((await w.read(offPath)).body).toContain("Changed silently")
    const first = await w.read(onPath)
    expect(first.fresh).toBe(true)
    const second = await w.read(onPath)
    expect(second).toMatchObject({ body: first.body, fresh: false })
    expect(second.calls.length).toBeGreaterThan(0)
  })

  it("stores each route's answers with its own expiry, and the default without one", async () => {
    const both = world({ list: { ttlMs: 5_000 }, detail: { ttlMs: 7_000 } })
    expect(both.ttlOfValue((await both.read(LIST)).calls)).toEqual([5_000])
    expect(both.ttlOfValue((await both.read("/docs/d01")).calls)).toEqual([7_000])
    const one = world({ list: {}, detail: { ttlMs: 7_000 } })
    expect(one.ttlOfValue((await one.read(LIST)).calls)).toEqual([120_000])
    const none = world({})
    expect(none.ttlOfValue((await none.read("/docs/d01")).calls)).toEqual([120_000])
  })

  it("returns an oversized page without storing it, and still stores a small detail", async () => {
    const w = world({ maxEntryBytes: 600 })
    for (let pass = 0; pass < 2; pass++) {
      const page = await w.read(LIST)
      expect(new TextEncoder().encode(page.body).byteLength).toBeGreaterThan(600)
      expect(page).toMatchObject({ status: 200, fresh: true })
      expect(page.calls.filter((call) => call.method === "set" || call.method === "addToTag")).toEqual([])
    }
    const detail = await w.read("/docs/d01")
    expect(new TextEncoder().encode(detail.body).byteLength).toBeLessThan(600)
    expect((await w.read("/docs/d01")).fresh).toBe(false)
  })

  it.each([
    { off: "list", offPath: "/articles", onPath: "/articles/r1" },
    { off: "detail", offPath: "/articles/r1", onPath: "/articles" },
  ])("holds for a public route, which has no permission rules: $off: false", async ({ off, offPath, onPath }) => {
    const fixture = publicApp({ cache: { [off]: false } })
    const { calls } = record(fixture.cacheAdapter)
    const { list, detail } = fixture.publicArticles.handlers
    const read = async (path: string) => {
      calls.length = 0
      const id = path.split("/")[2]
      return (await (id === undefined ? list(fixture.request(path)) : detail(fixture.request(path), { id }))).status
    }
    for (let pass = 0; pass < 2; pass++) {
      expect(await read(offPath)).toBe(200)
      expect(ofResponses(calls)).toEqual([])
    }
    expect(await read(onPath)).toBe(200)
    expect(ofResponses(calls).some((call) => call.method === "set")).toBe(true)
  })

  it("applies the expiry and the size limit to a public route", async () => {
    const small = publicApp({ cache: { list: { ttlMs: 5_000 }, maxEntryBytes: 10 } })
    const refused = record(small.cacheAdapter).calls
    expect((await small.publicArticles.handlers.list(small.request("/articles"))).status).toBe(200)
    expect(ofResponses(refused).some((call) => call.method === "get")).toBe(true)
    expect(ofResponses(refused).filter((call) => call.method === "set" || call.method === "addToTag")).toEqual([])
    const large = publicApp({ cache: { list: { ttlMs: 5_000 }, maxEntryBytes: 100_000 } })
    const { calls } = record(large.cacheAdapter)
    await large.publicArticles.handlers.list(large.request("/articles"))
    expect(ofResponses(calls).filter((call) => call.method === "set" && !isNonce(String(call.key))).map((call) => call.ttlMs)).toEqual([5_000])
  })

  it("answers from the database and reports it when the cache cannot be read", async () => {
    const w = world({})
    const stored = { [LIST]: await w.read(LIST), "/docs/d01": await w.read("/docs/d01") }
    w.state.unreadable = true
    for (const [path, before] of Object.entries(stored)) {
      w.events.length = 0
      expect(await w.read(path)).toMatchObject({ status: 200, body: before.body, fresh: true })
      expect(w.events.filter((event) => event.name === "cache.operation.failure").map((event) => event.attributes)).toEqual([expect.objectContaining({ operation: "get" })])
    }
  })

  it("a write still retires the answers a process of the previous version cached for a route that is now off", async () => {
    const cache = new InMemoryCacheAdapter()
    ;(cache as { capabilities: unknown }).capabilities = { tagGenerationConsistency: "linearizable", coherenceScope: "shared" }
    const previous = httpCrudFixture({ cache: { adapter: cache, choice: {} } })
    const headers = { "content-type": "application/json", "idempotency-key": "k-1", "if-match": '"1"' }
    for (const choice of [{ list: false as const }, { detail: false as const }]) {
      previous.rows.set("r1", { id: "r1", tenantId: "tenant-1", name: "before", version: 1 })
      const answers = async () => [
        await (await previous.handlers.list(new Request("https://x/people"))).text(),
        await (await previous.handlers.detail(new Request("https://x/people/r1"), { id: "r1" })).text(),
      ]
      const now = httpCrudFixture({ cache: { adapter: cache, choice } })
      now.rows.set("r1", { id: "r1", tenantId: "tenant-1", name: "before", version: 1 })
      for (const answer of await answers()) expect(answer).toContain("before")
      previous.rows.set("r1", { id: "r1", tenantId: "tenant-1", name: "after", version: 2 })
      for (const answer of await answers()) expect(answer).toContain("before")
      const written = await now.handlers.update(new Request("https://x/people/r1", { method: "PATCH", body: JSON.stringify({ name: "after" }), headers }), { params: Promise.resolve({ id: "r1" }) })
      expect(written.status).toBe(200)
      for (const answer of await answers()) expect(answer).toContain("after")
      // The next choice starts with an empty cache.
      await cache.clear()
    }
  })
})
