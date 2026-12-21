import { describe, expect, it } from "vitest"
import { InMemoryCacheAdapter } from "../../cache/inMemoryCacheAdapter"
import { applicationCacheService } from "../../cache/applicationCacheService"
import { buildCrudInvalidationTags } from "../crudHandlers/shared"
import { projectingMemory, pushdownApp, scenarios, seedDocs, seedPeople, type Row, type Scenario } from "./abacProjectionFixture"

type Mode = "entity" | "entity+scope"
const roles = ["no field policy", "mask always", "allowlist on a condition", "nested not/or condition"].map((name) => scenarios.find((s) => s.name === name)!)
const tenants = ["t1", "t2"]
const paths = [
  "/docs?pageSize=5", "/docs?pageSize=5&page=2", "/docs?pageSize=5&fields=id,title,secret", "/docs?pageSize=3&search=Doc",
  "/docs/d01", "/docs/d02", "/docs/d05", "/docs/dx1", "/docs/missing", "/docs/d01?fields=id,secret",
]

const clone = (rows: readonly Row[]): Row[] => rows.map((row) => ({ ...row }))
const answer = async (response: Response) => ({ status: response.status, body: await response.text() })

/** A cached application and an oracle that reads the same rows through a cache nothing ever warmed. */
function world(mode: Mode) {
  const tables: Record<string, Row[]> = { pd_doc: clone(seedDocs as unknown as Row[]), pd_person: clone(seedPeople as unknown as Row[]) }
  const store = projectingMemory(tables)
  const cache = new InMemoryCacheAdapter()
  const cached = new Map<string, ReturnType<typeof pushdownApp>>()
  const key = (role: Scenario, tenant: string) => `${role.name}|${tenant}`
  for (const role of roles) for (const tenant of tenants) cached.set(key(role, tenant), pushdownApp({ provider: () => store.persistence, scenario: role, tenant, cache, ...({ invalidation: mode } as object) }))
  const read = (app: ReturnType<typeof pushdownApp>, path: string) => path.startsWith("/docs/") ? app.docHandlers.detail(app.get(path), { id: path.split("/")[2]!.split("?")[0]! } as never) : app.docHandlers.list(app.get(path))
  const oracle = (role: Scenario, tenant: string, path: string) =>
    read(pushdownApp({ provider: () => store.persistence, scenario: role, tenant, cache: new InMemoryCacheAdapter(), ...({ invalidation: mode } as object) }), path)
  /** What the write handler does after a commit: it advances the tags `buildCrudInvalidationTags` names. */
  const invalidate = async (tenant: string, id?: string) => {
    const context = { scope: { kind: "tenant", tenantId: tenant }, scopeId: `tenant:${tenant}` } as never
    await applicationCacheService(cache, true).invalidateTags(buildCrudInvalidationTags("pd-doc", context, mode, id))
  }
  const compare = async (label: string) => {
    for (const role of roles) for (const tenant of tenants) for (const path of paths) {
      const expected = await answer(await oracle(role, tenant, path))
      // Twice: the first read fills, the second is served from the cache.
      for (let pass = 0; pass < 2; pass++) expect(await answer(await read(cached.get(key(role, tenant))!, path)), `${label}: ${role.name} ${tenant} ${path} pass ${pass}`).toEqual(expected)
    }
  }
  const readCached = (role: Scenario, tenant: string, path: string) => read(cached.get(key(role, tenant))!, path).then(answer)
  return { tables, cache, invalidate, compare, readCached, calls: store.calls }
}

describe("cache parity: cached and uncached responses are identical", () => {
  for (const mode of ["entity", "entity+scope"] as const) {
    it(`across writes, tenants and roles (invalidation "${mode}")`, async () => {
      const w = world(mode)
      await w.compare("cold")
      const docs = w.tables.pd_doc!
      // update one row of t1: its detail and every list change, other rows' details do not
      docs.find((row) => row.id === "d01")!.title = "Renamed"
      docs.find((row) => row.id === "d01")!.version = 9
      await w.invalidate("t1", "d01")
      await w.compare("after update")
      // update a row of the other tenant
      docs.find((row) => row.id === "dx1")!.status = "closed"
      await w.invalidate("t2", "dx1")
      await w.compare("after other-tenant update")
      // create
      docs.push({ ...docs.find((row) => row.id === "d02")!, id: "d99", title: "Brand new" })
      await w.invalidate("t1")
      await w.compare("after create")
      // delete
      docs.splice(docs.findIndex((row) => row.id === "d05"), 1)
      await w.invalidate("t1", "d05")
      await w.compare("after delete")
    }, 120_000)
  }

  it("a write to one row keeps the other rows' cached details and retires its own (the point of per-row tags)", async () => {
    const w = world("entity")
    const role = roles[0]!
    await w.readCached(role, "t1", "/docs/d01")
    await w.readCached(role, "t1", "/docs/d02")
    // d02 changes underneath without an invalidation: only a cache hit can still show the old title.
    const oldTitle = w.tables.pd_doc!.find((row) => row.id === "d02")!.title as string
    w.tables.pd_doc!.find((row) => row.id === "d02")!.title = "Changed silently"
    w.tables.pd_doc!.find((row) => row.id === "d01")!.title = "Renamed"
    await w.invalidate("t1", "d01")
    expect((await w.readCached(role, "t1", "/docs/d02")).body).toContain(oldTitle)
    expect((await w.readCached(role, "t1", "/docs/d01")).body).toContain("Renamed")
  })

  it("the comparison detects a missed invalidation", async () => {
    const w = world("entity")
    await w.compare("warm")
    w.tables.pd_doc!.find((row) => row.id === "d01")!.title = "Renamed"
    await expect(w.compare("no invalidation")).rejects.toThrow()
  }, 60_000)

  it("a write that names no row, or a row without its own tag, still retires every detail (fail closed)", async () => {
    const w = world("entity")
    await w.compare("warm")
    w.tables.pd_doc!.find((row) => row.id === "d02")!.title = "Renamed"
    await w.invalidate("t1", "x".repeat(300))
    await w.compare("after a write that names an untaggable row")
  }, 60_000)
})

describe("cache invalidation without an explicit setting", () => {
  const setup = () => {
    const tables: Record<string, Row[]> = { pd_doc: clone(seedDocs as unknown as Row[]), pd_person: clone(seedPeople as unknown as Row[]) }
    const store = projectingMemory(tables)
    const cache = new InMemoryCacheAdapter()
    const asked: string[] = []
    const original = cache.getTagGeneration.bind(cache)
    cache.getTagGeneration = async (tag: string) => { asked.push(tag); return original(tag) }
    const role = scenarios.find((candidate) => candidate.name === "no field policy")!
    const app = pushdownApp({ provider: () => store.persistence, scenario: role, cache })
    return { tables, cache, asked, app, role, store }
  }
  const read = (app: ReturnType<typeof pushdownApp>, path: string) => path.startsWith("/docs/") ? app.docHandlers.detail(app.get(path), { id: path.split("/")[2]!.split("?")[0]! } as never) : app.docHandlers.list(app.get(path))

  it("an entity that includes another keeps the tenant-wide scope tag on its reads", async () => {
    const { app, asked } = setup()
    await read(app, "/docs?pageSize=5")
    await read(app, "/docs/d01")
    expect(asked.some((tag) => tag.endsWith(":scope"))).toBe(true)
  })

  it("writing the included entity shows in the parent's cached list and detail", async () => {
    const { app, tables, role, store } = setup()
    const paths = ["/docs?pageSize=5&include=author", "/docs/d01?include=author", "/docs/d02?include=author", "/docs?pageSize=5&include=author&fields=id,authorId,title"]
    const fresh = (path: string) => read(pushdownApp({ provider: () => store.persistence, scenario: role, cache: new InMemoryCacheAdapter() }), path)
    for (const path of paths) expect(await answer(await read(app, path)), path).toEqual(await answer(await fresh(path)))
    expect((await answer(await read(app, "/docs/d01?include=author"))).body).toContain("Pat")
    const person = tables.pd_person!.find((row) => row.id === "p1")!
    person.name = "Renamed author"
    // The included author's name is visible to the caller. The write retires nothing of the parent's, and the parent's cached page
    // carries no included data, so the cached routes must show the new name.
    for (const path of paths) {
      const actual = await answer(await read(app, path))
      expect(actual, path).toEqual(await answer(await fresh(path)))
    }
    const withP1 = tables.pd_doc!.find((row) => row.authorId === "p1" && row.tenantId === "t1")!.id as string
    expect((await answer(await read(app, `/docs/${withP1}?include=author`))).body).toContain("Renamed author")
    expect((await answer(await read(app, "/docs?pageSize=5&include=author"))).body).toContain("Renamed author")
  })
})

