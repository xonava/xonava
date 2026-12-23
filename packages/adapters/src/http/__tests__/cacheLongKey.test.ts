import { describe, expect, it } from "vitest"
import { InMemoryCacheAdapter } from "../../cache/inMemoryCacheAdapter"
import { applicationCacheService } from "../../cache/applicationCacheService"
import { buildCrudInvalidationTags } from "../crudHandlers/shared"
import { projectingMemory, pushdownApp, scenarios, seedDocs, seedPeople, type Row } from "./abacProjectionFixture"

const role = scenarios.find((candidate) => candidate.name === "no field policy")!
const filterPath = (ids: readonly string[]) =>
  `/docs?pageSize=5&filters=${encodeURIComponent(JSON.stringify({ logic: "AND", conditions: [{ field: "id", operator: "in", value: ids }] }))}`
/** Long enough that the percent-encoded key passes 2048 bytes, short enough that the filter string itself does not. */
const longIds = (tail: string) => [...Array.from({ length: 90 }, (_, i) => `absent-value-${i}`), tail]

function world() {
  const tables: Record<string, Row[]> = { pd_doc: (seedDocs as unknown as Row[]).map((row) => ({ ...row })), pd_person: (seedPeople as unknown as Row[]).map((row) => ({ ...row })) }
  const store = projectingMemory(tables)
  const cache = new InMemoryCacheAdapter()
  const app = pushdownApp({ provider: () => store.persistence, scenario: role, cache })
  const list = async (path: string) => {
    const response = await app.docHandlers.list(app.get(path))
    return { status: response.status, body: await response.text() }
  }
  return { tables, cache, list, calls: store.calls }
}

describe("list caching with a query too long for a literal key", () => {
  it("answers, serves the repeat from the cache, and keeps different long filters apart", async () => {
    const { list, calls } = world()
    const first = await list(filterPath(longIds("d01")))
    expect(first.status).toBe(200)
    expect(first.body).toContain('"d01"')
    const reads = calls.length
    expect(await list(filterPath(longIds("d01")))).toEqual(first)
    expect(calls.length).toBe(reads)
    const other = await list(filterPath(longIds("d02")))
    expect(other.body).toContain('"d02"')
    expect(other.body).not.toContain('"d01"')
  })

  it("invalidation retires a digest-keyed page", async () => {
    const { list, tables, cache } = world()
    const path = filterPath(longIds("d01"))
    const before = await list(path)
    tables.pd_doc!.find((row) => row.id === "d01")!.title = "Retitled"
    expect(await list(path)).toEqual(before)
    const context = { scope: { kind: "tenant", tenantId: "t1" }, scopeId: "tenant:t1" } as never
    await applicationCacheService(cache, true).invalidateTags(buildCrudInvalidationTags("pd-doc", context, "entity", "d01"))
    expect((await list(path)).body).toContain("Retitled")
  })

  it("serves uncached, not as a 500, a query the key serialiser cannot represent", async () => {
    const { list, calls } = world()
    const path = filterPath([...Array.from({ length: 90 }, (_, i) => `absent-value-with-a-long-tail-${i}`), "d01"])
    const first = await list(path)
    expect(first.status).toBe(200)
    const reads = calls.length
    expect(await list(path)).toEqual(first)
    expect(calls.length).toBeGreaterThan(reads)
  })
})
