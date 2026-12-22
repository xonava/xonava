import { describe, expect, it } from "vitest"
import { InMemoryCacheAdapter } from "../../cache/inMemoryCacheAdapter"
import {
  DOC_FIELDS, fieldSets, listPaths, projectingMemory, pushdownApp, scenarios, seedDocs, seedPeople,
  type FindManyCall, type HookMode, type Row, type Scenario,
} from "./abacProjectionFixture"

const tables = (): Record<string, Row[]> => ({ pd_doc: seedDocs.map((row) => ({ ...row })), pd_person: seedPeople.map((row) => ({ ...row })) })

function app(args: { scenario: Scenario | undefined; mode: "pushdown" | "full" | undefined; cursor?: boolean; hook?: HookMode; cache?: InMemoryCacheAdapter; grants?: boolean }) {
  const store = projectingMemory(tables())
  const built = pushdownApp({ provider: () => store.persistence, scenario: args.scenario, abacProjection: args.mode, ...(args.cursor ? { cursor: true } : {}), ...(args.hook ? { hook: args.hook } : {}), ...(args.cache ? { cache: args.cache } : {}), ...(args.grants === false ? { grants: false } : {}) })
  return { ...built, calls: store.calls, list: (path: string) => built.docHandlers.list(built.get(path)) }
}
const docCalls = (calls: readonly FindManyCall[]) => calls.filter((call) => call.entity === "pd_doc")
/** The tenant-scoped persistence widens every projection by the tenant field to verify each row, then strips it: the repository always sees it. */
const issued = (calls: readonly FindManyCall[]): string[] | undefined => { const projection = docCalls(calls).at(-1)!.projection; return projection === undefined ? undefined : [...projection].sort() }
const columns = (...names: string[]) => [...names, "tenantId"].sort()
const answer = async (response: Response) => ({ status: response.status, body: await response.text() })
const scenario = (name: string) => scenarios.find((candidate) => candidate.name === name)!

describe("ABAC list projection pushdown: parity", () => {
  for (const current of scenarios) {
    it(`answers byte for byte like a full read: ${current.name}`, async () => {
      const full = app({ scenario: current, mode: "full" })
      const pushed = app({ scenario: current, mode: "pushdown" })
      let narrowed = 0
      for (const path of [...listPaths(), "/docs?pageSize=5&include=author&fields=id,authorId,title", "/docs?pageSize=5&include=author", "/docs?pageSize=5&include=author&fields=id,title"]) {
        const expected = await answer(await full.list(path))
        const actual = await answer(await pushed.list(path))
        expect(actual, path).toEqual(expected)
        if (docCalls(pushed.calls).at(-1)?.projection !== undefined) narrowed += 1
      }
      // The matrix is not vacuous: every resolvable scenario narrowed reads, the unresolvable one never did.
      if (current.full || current.refusesFields) expect(narrowed).toBe(0)
      else expect(narrowed).toBeGreaterThan(10)
      // "full" restores 0.9: an ABAC list never asks for a projection.
      expect(docCalls(full.calls).every((call) => call.projection === undefined)).toBe(true)
      // The option absent is the default, pushdown: the same answers and the same reads as the explicit option.
      const absent = app({ scenario: current, mode: undefined })
      const explicit = app({ scenario: current, mode: "pushdown" })
      for (const path of ["/docs?pageSize=5&fields=id,title", "/docs?pageSize=5", "/docs?pageSize=5&include=author&fields=id,authorId,title"]) {
        expect(await answer(await absent.list(path)), path).toEqual(await answer(await full.list(path)))
        await explicit.list(path)
      }
      expect(docCalls(absent.calls).map((call) => call.projection)).toEqual(docCalls(explicit.calls).map((call) => call.projection))
    })
  }

  it("serves a hit and a miss of the same query identically", async () => {
    const pushed = app({ scenario: scenario("mask always"), mode: "pushdown" })
    const first = await answer(await pushed.list("/docs?pageSize=5&fields=id,secret"))
    const second = await answer(await pushed.list("/docs?pageSize=5&fields=id,secret"))
    expect(second).toEqual(first)
    expect(docCalls(pushed.calls)).toHaveLength(1)
  })
})

describe("ABAC list projection pushdown: the columns the repository is asked for", () => {
  const projectionOf = async (current: Scenario, fields: string | undefined, extra = "") => {
    const pushed = app({ scenario: current, mode: "pushdown" })
    const response = await pushed.list(`/docs?pageSize=5${fields === undefined ? "" : `&fields=${fields}`}${extra}`)
    expect(response.status, await response.clone().text()).toBe(200)
    return issued(pushed.calls)
  }

  it("is the requested fields, the key, the version and the columns of the read policies' conditions", async () => {
    expect(await projectionOf(scenario("no field policy"), "title")).toEqual(columns("id", "title", "version"))
    expect(await projectionOf(scenario("mask always"), "title")).toEqual(columns("id", "title", "version"))
    expect(await projectionOf(scenario("mask depends on a non-requested column"), "title")).toEqual(columns("classification", "id", "title", "version"))
    expect(await projectionOf(scenario("nested not/or condition"), "title")).toEqual(columns("id", "owner", "status", "title", "version"))
    expect(await projectionOf(scenario("allowlist with a higher-priority deny"), "id,title")).toEqual(columns("id", "ranking", "title", "version"))
  })

  it("never includes the wide columns that nothing needs", async () => {
    for (const current of scenarios.filter((candidate) => !candidate.full && !candidate.refusesFields)) {
      const projection = await projectionOf(current, "id,title")
      expect(projection, current.name).toBeDefined()
      expect(projection).not.toContain("body")
      expect(projection).not.toContain("secret")
    }
  })

  it("is the full row when a dependency does not resolve to a column", async () => {
    expect(await projectionOf(scenario("condition on a name that is not a column"), "title")).toBeUndefined()
  })

  it("is the full row when the request names no fields", async () => {
    expect(await projectionOf(scenario("mask always"), undefined)).toBeUndefined()
  })

  it("adds the foreign key an include needs", async () => {
    expect(await projectionOf(scenario("mask always"), "id,authorId", "&include=author")).toEqual(columns("authorId", "id", "version"))
  })

  it("still masks a requested field whose masking depends on a column the request did not ask for", async () => {
    const pushed = app({ scenario: scenario("mask depends on a non-requested column"), mode: "pushdown" })
    const response = await pushed.list("/docs?pageSize=14&fields=id,secret")
    const { rows } = await response.json() as { rows: Array<{ id: string; secret: string }> }
    const restricted = new Set(seedDocs.filter((row) => row.tenantId === "t1" && row.classification === "restricted").map((row) => row.id))
    expect(restricted.size).toBeGreaterThan(0)
    for (const row of rows) expect(row.secret).toBe(restricted.has(row.id) ? "[REDACTED]" : seedDocs.find((doc) => doc.id === row.id)!.secret)
    expect(rows.every((row) => !("classification" in row))).toBe(true)
  })

  it("masks a requested field when an allow condition is UNKNOWN for some rows, as a full read does", async () => {
    const pushed = app({ scenario: scenario("allow mask on an UNKNOWN (NULL) condition"), mode: "pushdown" })
    const { rows } = await (await pushed.list("/docs?pageSize=14&fields=id,title")).json() as { rows: Array<{ id: string; title: string }> }
    const masked = new Set(seedDocs.filter((row) => row.owner === "ann" && row.tenantId === "t1").map((row) => row.id))
    expect(masked.size).toBeGreaterThan(0)
    expect(rows.some((row) => !masked.has(row.id))).toBe(true)
    for (const row of rows) expect(row.title).toBe(masked.has(row.id) ? "[REDACTED]" : seedDocs.find((doc) => doc.id === row.id)!.title)
    // NULL owner: the condition is UNKNOWN, an allow grants nothing, so the title is visible.
    expect(rows.find((row) => seedDocs.find((doc) => doc.id === row.id)!.owner === null)!.title).toMatch(/^Title/)
  })

  it("never lets a request name a field a deny omitted, and reads nothing for it", async () => {
    const pushed = app({ scenario: scenario("deny on an UNKNOWN (NULL) condition"), mode: "pushdown" })
    expect((await pushed.list("/docs?pageSize=14&fields=id,secret")).status).toBe(400)
    expect(docCalls(pushed.calls)).toHaveLength(0)
    const { rows } = await (await pushed.list("/docs?pageSize=14&fields=id,title")).json() as { rows: Array<Record<string, unknown>> }
    expect(rows.every((row) => typeof row.title === "string")).toBe(true)
    expect(issued(pushed.calls)).toEqual(columns("id", "owner", "title", "version"))
  })

  it("keeps the allowlist's omissions for every field of a narrowed row, and leaves rows outside it whole", async () => {
    const pushed = app({ scenario: scenario("allowlist on a condition"), mode: "pushdown" })
    const { rows } = await (await pushed.list("/docs?pageSize=14&fields=id,title,secret,body,status")).json() as { rows: Array<Record<string, unknown>> }
    const open = rows.filter((row) => row.status === "open")
    expect(open.length).toBeGreaterThan(0)
    for (const row of open) { expect(row).not.toHaveProperty("secret"); expect(row).not.toHaveProperty("body") }
    for (const row of rows.filter((candidate) => candidate.status !== "open")) { expect(row).toHaveProperty("secret"); expect(row).toHaveProperty("body") }
  })
})

describe("ABAC list projection pushdown: refusals are unchanged", () => {
  it("refuses query probes of hidden fields with the same answers, and the forged fields lists", async () => {
    const current = scenario("mask always")
    const full = app({ scenario: current, mode: "full", grants: false })
    const pushed = app({ scenario: current, mode: "pushdown", grants: false })
    for (const path of listPaths().filter((candidate) => !candidate.includes("pageSize=5&page"))) {
      const expected = await answer(await full.list(path))
      expect(await answer(await pushed.list(path)), path).toEqual(expected)
    }
    const before = docCalls(pushed.calls).length
    const probe = await pushed.list(`/docs?sorting=${encodeURIComponent(JSON.stringify([{ id: "secret", desc: false }]))}`)
    expect(probe.status).toBe(400)
    expect((await pushed.list("/docs?fields=__proto__")).status).toBe(400)
    expect(docCalls(pushed.calls)).toHaveLength(before)
  })

  it("is not steerable from the request: option, read-set and hook names in the query string change nothing", async () => {
    const full = app({ scenario: scenario("mask always"), mode: "full" })
    const forged = "&abacProjection=pushdown&list[abacProjection]=pushdown&projectResultReads=body&readSet=secret,body&projection=body"
    const expected = await answer(await full.list("/docs?pageSize=5&fields=id,secret"))
    expect(await answer(await full.list(`/docs?pageSize=5&fields=id,secret${forged}`))).toEqual(expected)
    expect(docCalls(full.calls).every((call) => call.projection === undefined)).toBe(true)
    const pushed = app({ scenario: scenario("mask always"), mode: "pushdown" })
    const forgedPushed = await answer(await pushed.list(`/docs?pageSize=5&fields=id,secret${forged}`))
    expect(forgedPushed).toEqual(expected)
    expect(issued(pushed.calls)).toEqual(columns("id", "secret", "version"))
  })
})

describe("ABAC list projection pushdown: cursor routes", () => {
  it("keeps the sort fields in the read set, pages like a full read, and still refuses page and pageSize", async () => {
    const current = scenario("mask depends on a non-requested column")
    const full = app({ scenario: current, mode: "full", cursor: true })
    const pushed = app({ scenario: current, mode: "pushdown", cursor: true })
    let cursor: string | undefined
    for (let page = 0; page < 3; page += 1) {
      const query = `/docs?limit=4&fields=title,secret&sorting=${encodeURIComponent(JSON.stringify([{ id: "ranking", desc: false }, { id: "id", desc: false }]))}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`
      const expected = await answer(await full.list(query))
      const actual = await answer(await pushed.list(query))
      expect(actual).toEqual(expected)
      expect(issued(pushed.calls)).toEqual(columns("classification", "id", "ranking", "secret", "title", "version"))
      cursor = (JSON.parse(actual.body) as { pageInfo?: { endCursor?: string } }).pageInfo?.endCursor
      expect(cursor).toBeDefined()
    }
    for (const query of ["page=1", "pageSize=3", "page=2&pageSize=3"]) expect((await pushed.list(`/docs?fields=title&${query}`)).status, query).toBe(400)
    expect(docCalls(pushed.calls)).toHaveLength(3)
  })

  it("includes the default sort field of a cursor route, and reads full rows when the sort cannot be resolved", async () => {
    const pushed = app({ scenario: scenario("mask always"), mode: "pushdown", cursor: true })
    expect((await pushed.list("/docs?limit=3&fields=title")).status).toBe(200)
    expect(issued(pushed.calls)).toEqual(columns("id", "title", "version"))
    const refused = await pushed.list(`/docs?limit=3&fields=title&sorting=${encodeURIComponent(JSON.stringify([{ id: "secret", desc: false }]))}`)
    expect(refused.status).toBe(400)
    expect(docCalls(pushed.calls)).toHaveLength(1)
  })
})

describe("ABAC list projection pushdown: projectResult hooks", () => {
  const path = "/docs?pageSize=14&fields=id,title"
  it("an undeclared hook forces a full read and the same answer", async () => {
    const current = scenario("mask always")
    const hooked = app({ scenario: current, mode: "pushdown", hook: "undeclared" })
    const baseline = app({ scenario: current, mode: "full", hook: "undeclared" })
    expect(await answer(await hooked.list(path))).toEqual(await answer(await baseline.list(path)))
    expect(issued(hooked.calls)).toBeUndefined()
  })

  it("a hook that declares its reads gets them in the narrowed read and answers the same", async () => {
    const current = scenario("mask depends on a non-requested column")
    const hooked = app({ scenario: current, mode: "pushdown", hook: "declared" })
    const baseline = app({ scenario: current, mode: "full", hook: "declared" })
    const expected = await answer(await baseline.list(path))
    expect(await answer(await hooked.list(path))).toEqual(expected)
    expect(issued(hooked.calls)).toEqual(columns("body", "classification", "id", "title", "version"))
    expect(expected.body).toContain("+")
  })

  it("a hook with the option unset and no declared reads still reads full rows", async () => {
    const plain = app({ scenario: scenario("mask always"), mode: undefined, hook: "undeclared" })
    expect((await plain.list(path)).status).toBe(200)
    expect(issued(plain.calls)).toBeUndefined()
    const full = app({ scenario: scenario("mask always"), mode: "full", hook: "undeclared" })
    expect(await answer(await plain.list(path))).toEqual(await answer(await full.list(path)))
  })
})

describe("ABAC list projection pushdown: the cache", () => {
  const path = "/docs?pageSize=5&fields=id,title"
  it("never serves a full-read page to a pushed-down read, or the other way round: the read set is part of the key", async () => {
    const cache = new InMemoryCacheAdapter()
    const current = scenario("mask depends on a non-requested column")
    const full = app({ scenario: current, mode: "full", cache })
    const pushed = app({ scenario: current, mode: "pushdown", cache })
    await full.list(path)
    expect(docCalls(full.calls)).toHaveLength(1)
    await full.list(path)
    expect(docCalls(full.calls)).toHaveLength(1)
    // Same scope, same digest, same query: a different read set is a different entry.
    await pushed.list(path)
    expect(docCalls(pushed.calls)).toHaveLength(1)
    await pushed.list(path)
    expect(docCalls(pushed.calls)).toHaveLength(1)
    const again = app({ scenario: current, mode: "full", cache })
    await again.list(path)
    expect(docCalls(again.calls)).toHaveLength(0)
  })

  it("keys a pushed-down page by its columns: a request that needs more columns reads again", async () => {
    const cache = new InMemoryCacheAdapter()
    const narrow = app({ scenario: scenario("mask always"), mode: "pushdown", cache })
    const wide = app({ scenario: scenario("mask always"), mode: "pushdown", cache })
    await narrow.list(path)
    expect(issued(narrow.calls)).toEqual(columns("id", "title", "version"))
    await wide.list("/docs?pageSize=5&fields=id,title,body")
    expect(issued(wide.calls)).toEqual(columns("body", "id", "title", "version"))
    const body = await (await wide.list("/docs?pageSize=5&fields=id,title,body")).json() as { rows: Array<Record<string, unknown>> }
    expect(body.rows.every((row) => typeof row.body === "string")).toBe(true)
  })
})

describe("ABAC list projection pushdown: the fixture is not vacuous", () => {
  it("sees every field set and scenario", () => {
    expect(fieldSets.length).toBeGreaterThan(10)
    expect(scenarios.length).toBeGreaterThan(8)
    expect(DOC_FIELDS).toContain("body")
  })
})
