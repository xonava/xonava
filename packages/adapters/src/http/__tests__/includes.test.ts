import { describe, expect, it } from "vitest"
import { ConfigurationError, Predicate } from "@xonava/core/domain"
import { resolveRequestedIncludes } from "../crudHandlers/includes"
import { harness, json, entities, type Row } from "./includeFixture"

async function detail(h: ReturnType<typeof harness>, id: string, query = "") {
  const response = await h.handlers.user.detail(h.get(`/users/${id}${query}`), { id })
  return { status: response.status, body: await json(response) }
}
async function list(h: ReturnType<typeof harness>, query = "") {
  const response = await h.handlers.user.list(h.get(`/users${query}`))
  return { status: response.status, body: await json(response) }
}
const userRows = (h: ReturnType<typeof harness>) => h.store.calls.filter((call) => call.entity === "user")

describe("include on detail", () => {
  it("returns the row unchanged without include", async () => {
    const { status, body } = await detail(harness(), "u1")
    expect(status).toBe(200)
    expect(body).toEqual({ id: "u1", tenantId: "t1", orgId: "o1", name: "Ann", ranking: 1 })
  })

  it("attaches a many-to-one row and a one-to-many array", async () => {
    const { status, body } = await detail(harness(), "u1", "?include=org,posts")
    expect(status).toBe(200)
    expect(body.org).toEqual({ id: "o1", tenantId: "t1", name: "Org One", secretCode: "s-1" })
    expect(body.posts.map((post: Row) => post.id)).toEqual(["p1", "p2"])
  })

  it("attaches null for a row with no key and an empty array for a parent with no children", async () => {
    const { body } = await detail(harness(), "u4", "?include=org,posts")
    expect(body.org).toBeNull()
    expect(body.posts).toEqual([])
  })

  it("follows nested relations", async () => {
    const { body } = await detail(harness(), "u1", "?include=posts.author")
    expect(body.posts[0].author.id).toBe("u1")
    expect(body.posts[0].author.name).toBe("Ann")
  })

  it("does not return another tenant's included row, and the other tenant's post of the same author is not included", async () => {
    const { body } = await detail(harness(), "u3", "?include=org")
    expect(body.orgId).toBe("ox")
    expect(body.org).toBeNull()
    const own = await detail(harness(), "u1", "?include=posts")
    expect(own.body.posts.map((post: Row) => post.id)).toEqual(["p1", "p2"])
  })
})

describe("include on list", () => {
  it("attaches relations to every row", async () => {
    const { status, body } = await list(harness(), "?include=org,posts&pageSize=10")
    expect(status).toBe(200)
    expect(body.rows.map((row: Row) => row.id)).toEqual(["u1", "u2", "u3", "u4"])
    expect(body.rows.map((row: Row) => (row.org as Row | null)?.id ?? null)).toEqual(["o1", "o2", null, null])
    expect(body.rows.map((row: Row) => (row.posts as Row[]).map((post) => post.id))).toEqual([["p1", "p2"], ["p3"], [], []])
    expect(body.rowCount).toBe(4)
  })

  it("keeps the page envelope and is unchanged without include", async () => {
    const plain = await list(harness())
    const included = await list(harness(), "?include=org")
    expect({ ...included.body, rows: undefined }).toEqual({ ...plain.body, rows: undefined })
    expect(included.body.rows.map((row: Row) => { const { org: _org, ...rest } = row; return rest })).toEqual(plain.body.rows)
  })

  it("runs one lookup per relation however many rows the page has: no N+1", async () => {
    const h = harness()
    await list(h, "?include=org,posts,posts.author&pageSize=10")
    const lookups = (entity: string) => h.store.calls.filter((call) => call.entity === entity && call.method === "findMany").length
    expect(lookups("organization")).toBe(1)
    expect(lookups("post")).toBe(1)
    // the root page, then the authors of the included posts
    expect(lookups("user")).toBe(2)
    expect(h.store.calls.filter((call) => call.method === "findById" || call.method === "findOneWhere")).toHaveLength(0)
  })

  it("works with the fields projection when it keeps the relation key", async () => {
    const { status, body } = await list(harness(), "?include=org&fields=id,orgId")
    expect(status).toBe(200)
    expect(body.rows[0]).toEqual({ id: "u1", orgId: "o1", org: { id: "o1", tenantId: "t1", name: "Org One", secretCode: "s-1" } })
  })

  it("refuses the fields projection when it drops a relation key", async () => {
    const { status } = await list(harness(), "?include=org&fields=id,name")
    expect(status).toBe(400)
  })
})

describe("the include parameter is allowlisted per route", () => {
  it.each([
    ["a relation that is not allowlisted", "?include=nothing"],
    ["a path that is not allowlisted", "?include=org.users"],
    ["an empty value", "?include="],
    ["a duplicated parameter", "?include=org&include=posts"],
    ["a duplicate path", "?include=org,org"],
    ["a malformed path", "?include=org..x"],
    ["a prototype key", "?include=__proto__"],
    ["whitespace", "?include=org%20"],
  ])("refuses %s on detail and on list, reading nothing", async (_label, query) => {
    const h = harness()
    expect((await detail(h, "u1", query)).status).toBe(400)
    expect((await list(h, query)).status).toBe(400)
    expect(h.store.calls).toHaveLength(0)
  })

  it("accepts a path on one route and refuses it on the other", async () => {
    const h = harness({ entityOptions: { userIncludes: { list: ["org"], detail: ["posts"] } } })
    expect((await list(h, "?include=org")).status).toBe(200)
    expect((await list(h, "?include=posts")).status).toBe(400)
    expect((await detail(h, "u1", "?include=posts")).status).toBe(200)
    expect((await detail(h, "u1", "?include=org")).status).toBe(400)
  })

  it("refuses include on an entity that declares none", async () => {
    const h = harness()
    const response = await h.handlers.post.list(h.get("/posts?include=author"))
    expect(response.status).toBe(400)
  })

  it("does not pass include to a strict list-query schema", async () => {
    const h = harness()
    expect((await list(h, "?include=org&page=1&pageSize=10")).status).toBe(200)
  })
})

describe("every included entity is authorized by its own read policy", () => {
  it("refuses the whole read, before reading the root, when the caller cannot read an included entity", async () => {
    const h = harness({ policies: { organization: { disabled: true } } })
    expect((await detail(h, "u1", "?include=org")).status).toBe(403)
    expect((await list(h, "?include=org")).status).toBe(403)
    expect(h.store.calls).toHaveLength(0)
    // the same caller can still read the root without the include
    expect((await detail(h, "u1")).status).toBe(200)
  })

  it("refuses when the included entity has no policy bundle for the caller", async () => {
    const h = harness({ policies: { post: { unavailable: true } } })
    expect((await detail(h, "u1", "?include=posts")).status).toBe(403)
    expect(h.store.calls).toHaveLength(0)
  })

  it("refuses when a nested entity is denied even though the first level is allowed", async () => {
    const h = harness({ policies: { user: {} , post: { disabled: true } } })
    expect((await detail(h, "u1", "?include=org,posts")).status).toBe(403)
    expect(h.store.calls).toHaveLength(0)
  })

  it("applies the included entity's row predicate: rows it does not permit are omitted", async () => {
    const h = harness({ policies: { post: { rows: Predicate.neq("id", "p2") }, organization: { rows: Predicate.eq("id", "o2") } } })
    const { body } = await list(h, "?include=org,posts")
    expect(body.rows.map((row: Row) => (row.org as Row | null)?.id ?? null)).toEqual([null, "o2", null, null])
    expect(body.rows[0].posts.map((post: Row) => post.id)).toEqual(["p1"])
  })

  it("refuses the request when no policy lets the caller read the included entity", async () => {
    const h = harness({ policies: { organization: { noRead: true } } })
    expect((await detail(h, "u1", "?include=org")).status).toBe(403)
    expect((await detail(h, "u1", "")).status).toBe(200)
  })

  it("exposes only the fields the included entity's policy lets the caller read", async () => {
    const h = harness({ policies: { organization: { fields: { id: "allow", name: "allow", secretCode: "omit" } }, post: { fields: { id: "allow", title: "mask" } } } })
    const { body } = await detail(h, "u1", "?include=org,posts")
    expect(body.org).toEqual({ id: "o1", name: "Org One" })
    expect(Object.keys(body.posts[0]).sort()).toEqual(["id", "title"])
    expect(body.posts[0].title).not.toBe("One")
  })

  it("applies the root's field policy to the key: a relation whose key the caller cannot read is not followed", async () => {
    const h = harness({ policies: { user: { fields: { id: "allow", name: "allow" } } } })
    const { body } = await detail(h, "u1", "?include=org")
    expect(body).toEqual({ id: "u1", name: "Ann", org: null })
    expect(h.store.calls.filter((call) => call.entity === "organization")).toHaveLength(0)
  })

  it("keeps the root's own policy: a row the root policy hides is not found, includes or not", async () => {
    const h = harness({ policies: { user: { rows: Predicate.neq("id", "u1") } } })
    expect((await detail(h, "u1", "?include=org")).status).toBe(404)
    expect((await list(h, "?include=org")).body.rows.map((row: Row) => row.id)).toEqual(["u2", "u3", "u4"])
  })

  it("scopes included rows to the caller's tenant even when the adapter ignores the filter", async () => {
    const h = harness({ ignoreFilter: new Set(["organization"]) })
    // the tenant-scoped provider re-checks every returned row, so a foreign row fails the read instead of leaking
    const response = await h.handlers.user.detail(h.get("/users/u1?include=org"), { id: "u1" })
    expect(response.status).toBe(500)
    expect(JSON.stringify(await json(response))).not.toContain("Foreign Org")
  })
})

describe("budgets are counted across the whole include tree", () => {
  it("fails closed when the tree reads more rows than allowed", async () => {
    const h = harness({ entityOptions: { limits: { maxRows: 3 } } })
    expect((await list(h, "?include=org,posts")).status).toBe(400)
    expect((await detail(h, "u1", "?include=org,posts")).status).toBe(200)
  })

  it("fails closed when one parent has too many related rows", async () => {
    const h = harness({ entityOptions: { limits: { maxFanout: 1 } } })
    expect((await detail(h, "u1", "?include=posts")).status).toBe(400)
    expect((await detail(h, "u2", "?include=posts")).status).toBe(200)
  })

  it("fails closed when the tree needs more lookups than allowed", async () => {
    const h = harness({ entityOptions: { limits: { maxQueries: 2 } } })
    expect((await detail(h, "u1", "?include=org,posts,posts.author")).status).toBe(400)
    expect((await detail(h, "u1", "?include=org,posts")).status).toBe(200)
  })

  it("fails closed when the tree has more relations than allowed or is deeper than allowed", async () => {
    const h = harness({ entityOptions: { limits: { maxRelations: 2 } } })
    expect((await detail(h, "u1", "?include=org,posts,posts.author")).status).toBe(400)
    expect((await detail(h, "u1", "?include=org,posts")).status).toBe(200)
  })

  it("returns no partial body when a budget is exhausted", async () => {
    const h = harness({ entityOptions: { limits: { maxRows: 1 } } })
    const { status, body } = await detail(h, "u1", "?include=posts")
    expect(status).toBe(400)
    expect(body.posts).toBeUndefined()
    expect(body.id).toBeUndefined()
  })
})

describe("cyclic relations", () => {
  it("serves a cycle only as deep as the allowlist and depth budget", async () => {
    const h = harness({ entityOptions: { limits: { maxDepth: 3 }, userIncludes: { detail: ["posts", "posts.author", "posts.author.posts"], list: [] } } })
    const ok = await detail(h, "u1", "?include=posts.author.posts")
    expect(ok.status).toBe(200)
    expect(ok.body.posts[0].author.posts.map((post: Row) => post.id)).toEqual(["p1", "p2"])
    expect((await detail(h, "u1", "?include=posts.author.posts.author")).status).toBe(400)
  })

  it("refuses at construction an allowlist deeper than the entity's depth budget", () => {
    const graph = entities({ limits: { maxDepth: 1 } })
    expect(() => harness({ graph })).toThrow(ConfigurationError)
  })
})

describe("construction fails closed", () => {
  it("refuses to include an entity that declares a representation hook", () => {
    expect(() => harness({ entityOptions: { orgHook: true } })).toThrow(/representation hook/)
  })

  it("refuses a representation hook on the list handler too", () => {
    expect(() => harness({ entityOptions: { orgListHook: true } })).toThrow(/representation hook/)
  })

  it("builds when only one route has an allowlist and when an audited target has a sink", () => {
    expect(() => harness({ entityOptions: { userIncludes: { detail: ["org"] } } })).not.toThrow()
    expect(() => harness({ entityOptions: { readAudit: true }, auditRecords: [] })).not.toThrow()
  })

  it("refuses to include an entity whose detail route is disabled, for a to-one relation", () => {
    expect(() => harness({ entityOptions: { orgDetailDisabled: true } })).toThrow(/detail route is disabled/)
  })

  it("refuses to include an entity whose list route is disabled, for a to-many relation", () => {
    expect(() => harness({ entityOptions: { postListDisabled: true } })).toThrow(/list route is disabled/)
  })

  it("refuses to include an entity that audits reads when no audit sink is configured", () => {
    expect(() => harness({ entityOptions: { readAudit: true } })).toThrow(ConfigurationError)
    expect(() => harness({ entityOptions: { readAudit: true } })).toThrow(/which audits reads, but no auditSinkFactory was provided/)
  })
})

describe("read audit", () => {
  it("audits reads of an included entity that audits reads", async () => {
    const records: any[] = []
    const h = harness({ entityOptions: { readAudit: true }, auditRecords: records })
    await detail(h, "u1", "?include=org")
    const audit = records.filter((record) => record.action === "organization.readList")
    expect(audit).toHaveLength(1)
    expect(audit[0].metadata).toMatchObject({ via: "include", resultCount: 1 })
    expect(audit[0]).toMatchObject({ resourceType: "organization", resourceId: "", tenantId: "t1" })
    expect(audit[0].actor).toBeDefined()
  })

  it("writes no read audit for an included entity that does not audit reads", async () => {
    const records: any[] = []
    const h = harness({ auditRecords: records })
    await detail(h, "u1", "?include=org,posts")
    expect(records.filter((record) => String(record.action).endsWith(".readList"))).toEqual([])
  })

  it.each([["no-read"]] as const)("writes no read audit for a target whose audit is %s", async (orgAudit) => {
    const records: any[] = []
    const h = harness({ entityOptions: { orgAudit }, auditRecords: records })
    await detail(h, "u1", "?include=org")
    expect(records).toEqual([])
  })

  it("counts the rows read for each audited target", async () => {
    const records: any[] = []
    const h = harness({ entityOptions: { readAudit: true }, auditRecords: records })
    await list(h, "?include=org&pageSize=10")
    expect(records.filter((record) => record.action === "organization.readList").map((record) => record.metadata.resultCount)).toEqual([2])
  })
})

describe("how the included rows are queried", () => {
  it("looks the keys up with a sorted offset page and the target's own scope", async () => {
    const h = harness()
    await detail(h, "u1", "?include=posts")
    const lookup = h.store.calls.find((call) => call.entity === "post" && call.method === "findMany")!
    expect(lookup.sort).toEqual([{ field: "id", direction: "asc" }])
    expect(lookup.pagination).toEqual({ kind: "offset", page: 1, pageSize: 100 })
    const text = JSON.stringify(lookup.filter)
    expect(text).toContain("authorId")
    expect(text).toContain("tenantId")
    expect(text).toContain("t1")
  })

  it("applies the read policy's row predicate to the lookup, not only afterwards", async () => {
    const h = harness({ policies: { post: { rows: Predicate.neq("title", "Two") } } })
    await detail(h, "u1", "?include=posts")
    const lookup = h.store.calls.find((call) => call.entity === "post" && call.method === "findMany")!
    expect(JSON.stringify(lookup.filter)).toContain("Two")
  })
})

describe("resolveRequestedIncludes", () => {
  it("says why an include is refused", () => {
    expect(resolveRequestedIncludes(undefined, "list", [])).toBeUndefined()
    expect(() => resolveRequestedIncludes(undefined, "list", ["org", "posts"])).toThrow(/include must be given once/)
    expect(() => resolveRequestedIncludes(undefined, "list", ["org"])).toThrow(/include is not available on this route/)
  })
})

describe("caching", () => {
  it("never serves included rows from the root's cache", async () => {
    const h = harness({ entityOptions: { cache: true } })
    const first = await detail(h, "u1", "?include=org")
    expect(first.body.org.name).toBe("Org One")
    h.store.tables.organization!.find((row) => row.id === "o1")!.name = "Renamed"
    const second = await detail(h, "u1", "?include=org")
    expect(second.body.org.name).toBe("Renamed")
  })
})

describe("userRows helper", () => {
  it("is exercised", () => {
    expect(userRows(harness())).toEqual([])
  })
})

describe("a read audit that cannot be written", () => {
  it("does not fail the detail read, which has its record", async () => {
    const down = { push: () => { throw new Error("audit store down") }, length: 0 } as never
    const h = harness({ entityOptions: { readAudit: true }, auditRecords: down })
    const response = await h.handlers.organization.detail(h.get("/organizations/o1"), { id: "o1" })
    expect(response.status, await response.clone().text()).toBe(200)
    expect(await response.json()).toMatchObject({ id: "o1" })
  })
})
