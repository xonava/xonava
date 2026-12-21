import { describe, expect, it } from "vitest"
import { ConfigurationError, ValidationError } from "../../domain/errors"
import { Predicate } from "../../domain/predicate"
import { INCLUDE_PAGE_SIZE, prepareIncludes, type AuthorizedIncludeReader } from "../includeExecutor"
import { resolveIncludePlan } from "../includePlan"
import { INCLUDE_KEYS_PER_QUERY } from "../relations"
import { includeGraph, memoryReader, type Row } from "./includeFixture"

const orgs: Row[] = [{ id: "o1", tenantId: "t1", name: "Org One" }, { id: "o2", tenantId: "t1", name: "Org Two" }]
const users: Row[] = [
  { id: "u1", tenantId: "t1", orgId: "o1", name: "Ann", ranking: 1 },
  { id: "u2", tenantId: "t1", orgId: "o1", name: "Bob", ranking: 2 },
  { id: "u3", tenantId: "t1", orgId: "o2", name: "Cy", ranking: 3 },
  { id: "u4", tenantId: "t1", orgId: null, name: "Di", ranking: 4 },
]
const posts: Row[] = [
  { id: "p1", tenantId: "t1", authorId: "u1", title: "One" },
  { id: "p2", tenantId: "t1", authorId: "u1", title: "Two" },
  { id: "p3", tenantId: "t1", authorId: "u3", title: "Three" },
]
const data = { organization: orgs, user: users, post: posts }

async function run(paths: string[], rows: Row[], reader: AuthorizedIncludeReader, graph = includeGraph()) {
  const prepared = await prepareIncludes({ plan: resolveIncludePlan(graph.user, "list", paths), reader })
  return prepared.attach(rows)
}

describe("prepareIncludes and attach", () => {
  it("attaches many-to-one as a row or null and one-to-many as an array, in primary-key order", async () => {
    const { reader } = memoryReader(data)
    const result = await run(["org", "posts"], users, reader)
    expect(result.map((row) => (row.org as Row | null)?.id ?? null)).toEqual(["o1", "o1", "o2", null])
    expect(result.map((row) => (row.posts as Row[]).map((post) => post.id))).toEqual([["p1", "p2"], [], ["p3"], []])
  })

  it("never modifies its inputs and returns new rows", async () => {
    const { reader } = memoryReader(data)
    const input = users.map((row) => ({ ...row }))
    const snapshot = JSON.stringify(input)
    const result = await run(["org"], input, reader)
    expect(JSON.stringify(input)).toBe(snapshot)
    expect(result[0]).not.toBe(input[0])
    expect(Object.hasOwn(input[0]!, "org")).toBe(false)
  })

  it("returns copies without lookups for an empty plan or empty rows", async () => {
    const { reader, requests } = memoryReader(data)
    expect(await run([], users, reader)).toEqual(users)
    expect(await run(["org"], [], reader)).toEqual([])
    expect(requests).toHaveLength(0)
  })

  it("batches: one lookup per relation for any number of parents (no N+1)", async () => {
    const many = Array.from({ length: 60 }, (_, index) => ({ id: `u${index}`, tenantId: "t1", orgId: index % 2 ? "o1" : "o2", name: "n", ranking: index }))
    const { reader, requests } = memoryReader(data)
    await run(["org"], many, reader)
    expect(requests).toHaveLength(1)
    expect(requests[0]!.keys).toEqual(["o2", "o1"])
  })

  it("looks up distinct keys once, skips null and missing keys, and skips the lookup when there is none", async () => {
    const { reader, requests } = memoryReader(data)
    await run(["org"], [{ id: "x", orgId: null }, { id: "y" }, { id: "z", orgId: undefined }], reader)
    expect(requests).toHaveLength(0)
    await run(["org"], [{ id: "a", orgId: "o1" }, { id: "b", orgId: "o1" }], reader)
    expect(requests).toHaveLength(1)
    expect(requests[0]!.keys).toEqual(["o1"])
  })

  it("chunks keys at the query budget's in-list size and counts each chunk as a lookup", async () => {
    const parents = Array.from({ length: INCLUDE_KEYS_PER_QUERY + 1 }, (_, index) => ({ id: `u${index}`, orgId: `o${index}` }))
    const { reader, requests } = memoryReader(data)
    await run(["org"], parents, reader)
    expect(requests.map((request) => request.keys.length)).toEqual([INCLUDE_KEYS_PER_QUERY, 1])
  })

  it("chunks and pages at the entity's keysPerQuery and pageSize limits", async () => {
    const parents = Array.from({ length: 5 }, (_, index) => ({ id: `u${index}`, orgId: `o${index}` }))
    const small = memoryReader(data)
    await run(["org"], parents, small.reader, includeGraph({ limits: { keysPerQuery: 2, maxQueries: 8 } }))
    expect(small.requests.map((request) => request.keys.length)).toEqual([2, 2, 1])
    const posts = Array.from({ length: 3 }, (_, index) => ({ id: `p${index}`, tenantId: "t1", authorId: "u1", title: "t" }))
    const paged = memoryReader({ ...data, post: posts })
    const [row] = await run(["posts"], [users[0]!], paged.reader, includeGraph({ limits: { pageSize: 2, maxFanout: 10 } }))
    expect(paged.requests.map((request) => [request.page, request.pageSize])).toEqual([[1, 2], [2, 2]])
    expect((row!.posts as Row[]).map((post) => post.id)).toEqual(["p0", "p1", "p2"])
  })

  it("pages a lookup until a short page, and counts every page against the lookup budget", async () => {
    const manyPosts = Array.from({ length: 5 }, (_, index) => ({ id: `p${index}`, tenantId: "t1", authorId: "u1", title: "t" }))
    const { reader, requests } = memoryReader({ ...data, post: manyPosts }, { pageSize: 2 })
    const [row] = await run(["posts"], [users[0]!], reader, includeGraph({ limits: { maxFanout: 10 } }))
    expect((row!.posts as Row[]).map((post) => post.id)).toEqual(["p0", "p1", "p2", "p3", "p4"])
    expect(requests.map((request) => request.page)).toEqual([1, 2, 3])
    await expect(run(["posts"], [users[0]!], memoryReader({ ...data, post: manyPosts }, { pageSize: 2 }).reader, includeGraph({ limits: { maxFanout: 10, maxQueries: 2 } }))).rejects.toThrow(/lookups/)
  })

  it("asks for full pages and one extra empty page when the last page is exactly full", async () => {
    const exact = Array.from({ length: INCLUDE_PAGE_SIZE }, (_, index) => ({ id: `p${String(index).padStart(3, "0")}`, tenantId: "t1", authorId: "u1", title: "t" }))
    const { reader, requests } = memoryReader({ ...data, post: exact })
    await run(["posts"], [users[0]!], reader, includeGraph({ limits: { maxFanout: 1000, maxRows: 1000 } }))
    expect(requests.map((request) => [request.page, request.pageSize])).toEqual([[1, INCLUDE_PAGE_SIZE], [2, INCLUDE_PAGE_SIZE]])
  })

  it("attaches nested relations to the related rows and batches each level once", async () => {
    const { reader, requests } = memoryReader(data)
    const result = await run(["posts.author"], users, reader)
    const first = (result[0]!.posts as Row[])[0]!
    expect((first.author as Row).id).toBe("u1")
    expect(requests.map((request) => request.node.path)).toEqual(["posts", "posts.author"])
    // u1 and u3 wrote posts; both authors are looked up in one batch.
    expect(requests[1]!.keys).toEqual(["u1", "u3"])
  })

  it("follows a cycle only as deep as the plan, with every level read through the reader", async () => {
    const graph = includeGraph({ limits: { maxDepth: 3 }, userIncludes: ["posts", "posts.author", "posts.author.posts"] })
    const { reader, requests } = memoryReader(data)
    const result = await run(["posts.author.posts"], [users[0]!], reader, graph)
    const author = ((result[0]!.posts as Row[])[0]!.author) as Row
    expect((author.posts as Row[]).map((post) => post.id)).toEqual(["p1", "p2"])
    expect(Object.hasOwn((author.posts as Row[])[0]!, "author")).toBe(false)
    expect(requests.map((request) => request.node.path)).toEqual(["posts", "posts.author", "posts.author.posts"])
  })

  it("matches keys by kind and value: a string key never matches a number", async () => {
    const { reader } = memoryReader({ organization: [{ id: 1, tenantId: "t1", name: "numeric" }] })
    const result = await run(["org"], [{ id: "u", orgId: "1" }], reader)
    expect(result[0]!.org).toBeNull()
  })

  it("matches Date keys by instant and ignores non-finite, NaN and object keys", async () => {
    const instant = new Date("2026-01-01T00:00:00.000Z")
    const { reader, requests } = memoryReader({ organization: [{ id: instant, name: "dated" }] })
    const [row] = await run(["org"], [{ id: "u", orgId: new Date(instant.getTime()) }], reader)
    expect((row!.org as Row).name).toBe("dated")
    expect(requests).toHaveLength(1)
    await run(["org"], [{ orgId: Number.NaN }, { orgId: new Date("invalid") }, { orgId: {} }, { orgId: Infinity }, { orgId: Symbol.iterator as never }], reader)
    expect(requests).toHaveLength(1)
  })

  it("matches number and boolean keys", async () => {
    const { reader } = memoryReader({ organization: [{ id: 7, name: "seven" }, { id: true, name: "yes" }] })
    const result = await run(["org"], [{ orgId: 7 }, { orgId: true }, { orgId: false }], reader)
    expect(result.map((row) => (row.org as Row | null)?.name ?? null)).toEqual(["seven", "yes", null])
  })

  it("does not look up a parent whose key field the caller cannot read", async () => {
    const { reader, requests } = memoryReader(data)
    const result = await run(["org"], [{ id: "u1", name: "Ann" }], reader)
    expect(requests).toHaveLength(0)
    expect(result[0]!.org).toBeNull()
  })

  it("omits rows the reader does not return: denied related rows are null or absent from the array", async () => {
    const { reader } = memoryReader(data, { filter: (name) => name === "organization" ? Predicate.eq("id", "o1") : name === "post" ? Predicate.neq("id", "p2") : undefined })
    const result = await run(["org", "posts"], users, reader)
    expect(result.map((row) => (row.org as Row | null)?.id ?? null)).toEqual(["o1", "o1", null, null])
    expect((result[0]!.posts as Row[]).map((post) => post.id)).toEqual(["p1"])
  })

  it("exposes exactly the reader's representation, not the stored row", async () => {
    const { reader } = memoryReader(data, { project: (_entity, row) => ({ id: row.id }) })
    const [row] = await run(["org"], [users[0]!], reader)
    expect(row!.org).toEqual({ id: "o1" })
  })
})

describe("authorization", () => {
  it("authorizes each distinct target once, before any lookup", async () => {
    const { reader, requests, authorized } = memoryReader(data)
    const prepared = await prepareIncludes({ plan: resolveIncludePlan(includeGraph().user, "list", ["org", "posts.author"]), reader })
    expect(authorized.sort()).toEqual(["organization", "post", "user"])
    expect(requests).toHaveLength(0)
    await prepared.attach(users)
    expect(authorized).toHaveLength(3)
  })

  it("fails the whole read, reading nothing, when any target is denied", async () => {
    const { reader, requests } = memoryReader(data, { deny: new Set(["post"]) })
    await expect(prepareIncludes({ plan: resolveIncludePlan(includeGraph().user, "list", ["org", "posts"]), reader })).rejects.toThrow("denied")
    expect(requests).toHaveLength(0)
  })

  it("an asynchronous authorize that rejects fails the preparation", async () => {
    const { reader } = memoryReader(data)
    const denying: AuthorizedIncludeReader = { ...reader, authorize: () => Promise.reject(new ValidationError("no")) }
    await expect(prepareIncludes({ plan: resolveIncludePlan(includeGraph().user, "list", ["org"]), reader: denying })).rejects.toThrow(ValidationError)
  })

  it.each([[undefined], [null], [{}], [{ authorize: () => undefined }], [{ readPage: () => undefined }]])("refuses a reader that is not complete: %j", async (reader) => {
    await expect(prepareIncludes({ plan: resolveIncludePlan(includeGraph().user, "list", ["org"]), reader: reader as never })).rejects.toThrow(ConfigurationError)
  })
})

describe("budget exhaustion fails closed", () => {
  it("fails when the tree needs more lookups than maxQueries", async () => {
    const graph = includeGraph({ limits: { maxQueries: 2 } })
    const { reader } = memoryReader(data)
    await expect(run(["org", "posts", "posts.author"], users, reader, graph)).rejects.toThrow(/lookups/)
  })

  it("counts lookups across siblings and levels, not per relation", async () => {
    const graph = includeGraph({ limits: { maxQueries: 3 } })
    const { reader, requests } = memoryReader(data)
    await run(["org", "posts", "posts.author"], users, reader, graph)
    expect(requests).toHaveLength(3)
  })

  it("fails when the tree reads more rows than maxRows, counting every fetched row", async () => {
    const graph = includeGraph({ limits: { maxRows: 3 } })
    const { reader } = memoryReader(data)
    await expect(run(["org", "posts"], users, reader, graph)).rejects.toThrow(/related rows/)
    await expect(run(["org"], users, memoryReader(data).reader, includeGraph({ limits: { maxRows: 2 } }))).resolves.toHaveLength(4)
    await expect(run(["org"], users, memoryReader(data).reader, includeGraph({ limits: { maxRows: 1 } }))).rejects.toThrow(/related rows/)
  })

  it("fails when one parent has more related rows than maxFanout", async () => {
    const graph = includeGraph({ limits: { maxFanout: 1 } })
    const { reader } = memoryReader(data)
    await expect(run(["posts"], users, reader, graph)).rejects.toThrow(/per parent/)
    await expect(run(["posts"], [users[2]!], memoryReader(data).reader, graph)).resolves.toHaveLength(1)
  })

  it("never truncates: an exhausted budget returns no partial data", async () => {
    const graph = includeGraph({ limits: { maxRows: 2 } })
    const { reader } = memoryReader(data)
    const outcome = await run(["posts"], users, reader, graph).then(() => "ok", (error: unknown) => error)
    expect(outcome).toBeInstanceOf(ValidationError)
  })

  it("keeps a fresh budget for every attach call", async () => {
    const graph = includeGraph({ limits: { maxQueries: 1 } })
    const { reader } = memoryReader(data)
    const prepared = await prepareIncludes({ plan: resolveIncludePlan(graph.user, "list", ["org"]), reader })
    await prepared.attach(users)
    await expect(prepared.attach(users)).resolves.toHaveLength(4)
  })
})

describe("a reader that breaks its contract is never trusted", () => {
  const prepare = async (reader: AuthorizedIncludeReader) => (await prepareIncludes({ plan: resolveIncludePlan(includeGraph().user, "list", ["org"]), reader })).attach([{ id: "u1", orgId: "o1" }])
  const ok = { authorize: () => undefined }

  it("refuses a row for a key that was not requested (a cross-tenant leak looks like this)", async () => {
    await expect(prepare({ ...ok, readPage: () => Promise.resolve({ pageSize: 10, entries: [{ key: "other-tenant-org", row: { id: "x" } }] }) })).rejects.toThrow(/outside the requested keys/)
  })

  it.each([
    ["no result", undefined],
    ["entries that are not an array", { pageSize: 10, entries: {} }],
    ["a page size of zero", { pageSize: 0, entries: [] }],
    ["a fractional page size", { pageSize: 1.5, entries: [] }],
    ["more entries than the page size", { pageSize: 1, entries: [{ key: "o1", row: {} }, { key: "o1", row: {} }] }],
  ])("refuses a malformed page: %s", async (_label, page) => {
    await expect(prepare({ ...ok, readPage: () => Promise.resolve(page as never) })).rejects.toThrow(ConfigurationError)
  })

  it.each([
    ["a null entry", null],
    ["a null row", { key: "o1", row: null }],
    ["a missing key", { row: {} }],
    ["an unusable key", { key: {}, row: {} }],
  ])("refuses %s", async (_label, entry) => {
    await expect(prepare({ ...ok, readPage: () => Promise.resolve({ pageSize: 10, entries: [entry as never] }) })).rejects.toThrow(/outside the requested keys/)
  })

  it("refuses a to-one relation that matches more than one row", async () => {
    const duplicated = memoryReader({ organization: [{ id: "o1", name: "a" }, { id: "o1", name: "b" }] })
    await expect(prepare(duplicated.reader)).rejects.toThrow(/more than one row/)
  })
})

describe("include concurrency (includeLimits.concurrency)", () => {
  const slowReader = (inner: AuthorizedIncludeReader, track: { inFlight: number; peak: number }): AuthorizedIncludeReader => ({
    authorize: (target) => inner.authorize(target),
    readPage: async (request) => {
      track.inFlight += 1
      track.peak = Math.max(track.peak, track.inFlight)
      await new Promise((resolve) => setTimeout(resolve, 2))
      try { return await inner.readPage(request) } finally { track.inFlight -= 1 }
    },
  })
  const attachWith = async (concurrency: number, paths: string[], reader: AuthorizedIncludeReader) => {
    const graph = includeGraph({ limits: { concurrency } })
    return run(paths, users, reader, graph)
  }

  it("reads sibling relations one at a time by default and together when it is raised, with identical rows and the same lookups", async () => {
    const sequential = { inFlight: 0, peak: 0 }
    const parallel = { inFlight: 0, peak: 0 }
    const a = memoryReader(data)
    const b = memoryReader(data)
    const one = await attachWith(1, ["org", "posts"], slowReader(a.reader, sequential))
    const four = await attachWith(4, ["org", "posts"], slowReader(b.reader, parallel))
    expect(sequential.peak).toBe(1)
    expect(parallel.peak).toBe(2)
    expect(JSON.stringify(four)).toBe(JSON.stringify(one))
    expect(Object.keys(four[0]!)).toEqual(Object.keys(one[0]!))
    expect(b.requests.map((request) => request.node.name).sort()).toEqual(a.requests.map((request) => request.node.name).sort())
  })

  it("never has more siblings in flight than the limit, and still returns the sequential result for nested includes", async () => {
    const track = { inFlight: 0, peak: 0 }
    const m = memoryReader(data)
    const nested = await attachWith(2, ["org", "posts", "posts.author"], slowReader(m.reader, track))
    expect(track.peak).toBeLessThanOrEqual(2)
    expect(JSON.stringify(nested)).toBe(JSON.stringify(await attachWith(1, ["org", "posts", "posts.author"], memoryReader(data).reader)))
  })

  it("runs exactly `concurrency` siblings together when there are more siblings than the limit, with sequential rows", async () => {
    const paths = ["org", "org2", "posts"]
    const sequential = JSON.stringify(await attachWith(1, paths, memoryReader(data).reader))
    for (const [limit, expectedPeak] of [[2, 2], [3, 3], [8, 3]] as const) {
      const track = { inFlight: 0, peak: 0 }
      const result = await attachWith(limit, paths, slowReader(memoryReader(data).reader, track))
      expect(track.peak).toBe(expectedPeak)
      expect(JSON.stringify(result)).toBe(sequential)
    }
  })

  it("stops starting siblings after one fails and still waits for those already started", async () => {
    const started: string[] = []
    let live = 0
    const reader: AuthorizedIncludeReader = {
      authorize: () => undefined,
      readPage: async (request) => {
        started.push(request.node.name); live += 1
        await new Promise((resolve) => setTimeout(resolve, 2))
        live -= 1
        if (request.node.name === "org") throw new Error("broken org")
        return { rows: [], hasMore: false } as never
      },
    }
    await expect(attachWith(2, ["org", "org2", "posts"], reader)).rejects.toThrow("broken org")
    expect(live).toBe(0)
    expect(started).toEqual(["org", "org2"])
  })

  it("keeps the query budget exact and fails with the error of the first relation in plan order", async () => {
    const graph = includeGraph({ limits: { concurrency: 4, maxQueries: 1 } })
    const m = memoryReader(data)
    await expect(run(["org", "posts"], users, slowReader(m.reader, { inFlight: 0, peak: 0 }), graph)).rejects.toThrow(new ValidationError("include exceeds the maximum number of lookups"))
    expect(m.requests.length).toBeLessThanOrEqual(1)
    const broken: AuthorizedIncludeReader = { authorize: () => undefined, readPage: async (request) => { throw new Error(`broken ${request.node.name}`) } }
    await expect(attachWith(4, ["org", "posts"], broken)).rejects.toThrow("broken org")
  })

  it("refuses a concurrency that is not a positive whole number or is above the ceiling", () => {
    for (const bad of [0, -1, 1.5, 9]) expect(() => includeGraph({ limits: { concurrency: bad } })).toThrow(ConfigurationError)
  })
})
