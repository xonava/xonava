import { describe, expect, it } from "vitest"
import { forAllAsync, type Rng } from "../../../../../core/src/__tests__/differential/harness"
import { app, body, SESSION_HEADER, TENANT } from "../publicReadFixture"
import type { Row } from "../includeFixture"

/**
 * A public read must equal the authenticated read under an anonymous-equivalent policy (the same predicate, no caller
 * attributes), restricted to the projection, for any dataset and any query on projected fields; and no query that names a
 * field outside the projection may succeed or reveal one.
 */
const PROJECTION = ["id", "title", "body", "authorId"] as const
const TITLES = ["alpha", "beta", "gamma", "delta"]
const HIDDEN_FIELDS = ["draftNotes", "internalScore", "status", "tenantId", "version", "deletedAt"]

const built = app({ twin: true, twinPolicy: "published" })
const articles = built.store.tables.pub_article as Row[]

interface Dataset { readonly rows: Row[] }
function dataset(rng: Rng): Dataset {
  const count = rng.int(14)
  const rows: Row[] = []
  for (let index = 0; index < count; index += 1) {
    rows.push({
      id: `r${String(index).padStart(2, "0")}`, tenantId: rng.bool(0.8) ? TENANT : "t2", authorId: rng.pick(["a1", "a2", "ax"]), title: rng.pick(TITLES), body: `body-${index}`,
      status: rng.bool(0.6) ? "published" : "draft", draftNotes: `note-${index}`, internalScore: rng.int(100), version: 1, deletedAt: rng.bool(0.15) ? new Date("2026-01-01T00:00:00.000Z") : null,
    })
  }
  return { rows }
}
const load = (data: Dataset) => { articles.splice(0, articles.length, ...data.rows.map((row) => ({ ...row }))) }
const pick = (row: Row): Row => Object.fromEntries(PROJECTION.filter((field) => Object.hasOwn(row, field)).map((field) => [field, row[field]]))
const withSession = { [SESSION_HEADER]: "ok" }

function listQuery(rng: Rng): string {
  const params = new URLSearchParams()
  params.set("pageSize", String(1 + rng.int(5)))
  if (rng.bool()) params.set("page", String(1 + rng.int(3)))
  if (rng.bool()) {
    const first = rng.pick(["id", "title"])
    params.set("sorting", JSON.stringify([{ id: first, desc: rng.bool() }, ...(first === "title" && rng.bool() ? [{ id: "id" }] : [])]))
  }
  const conditions: unknown[] = []
  if (rng.bool()) conditions.push({ field: "title", operator: "eq", value: rng.pick(TITLES) })
  if (rng.bool(0.3)) conditions.push({ field: "authorId", operator: "eq", value: rng.pick(["a1", "a2"]) })
  if (conditions.length > 0) params.set("filters", JSON.stringify({ logic: rng.pick(["AND", "OR"]), conditions }))
  if (rng.bool(0.3)) params.set("fields", rng.subset(["id", "title", "body"], 0.7).concat("id").filter((field, index, all) => all.indexOf(field) === index).join(","))
  return params.toString()
}

describe("public reads equal the anonymous-equivalent authenticated read", () => {
  it("lists the same rows and count, through the projection", () => forAllAsync(
    "public read list equals authenticated list",
    (rng) => ({ data: dataset(rng), query: listQuery(rng) }),
    async ({ data, query }) => {
      load(data)
      const publicResponse = await built.publicArticles.handlers.list(built.request(`/articles?${query}`))
      const privateResponse = await built.privateArticles!.handlers.list(built.request(`/articles?${query}`, { headers: withSession }))
      expect(privateResponse.status).toBe(200)
      expect(publicResponse.status, await publicResponse.clone().text()).toBe(200)
      const expected = await body(privateResponse)
      const actual = await body(publicResponse)
      const requested = new URLSearchParams(query).get("fields")?.split(",")
      expect(actual.rows).toEqual(expected.rows.map((row: Row) => { const projected = pick(row); return requested ? Object.fromEntries(Object.entries(projected).filter(([field]) => requested.includes(field))) : projected }))
      expect(actual.rowCount).toBe(expected.rowCount)
      expect(JSON.stringify(actual)).not.toMatch(/note-|internalScore|tenantId|deletedAt|"status"/)
    },
    { runs: 60, describe: ({ data, query }) => `${data.rows.length} rows, ?${query}` },
  ), 120_000)

  it("answers a detail exactly as the authenticated read does, or as a missing row", () => forAllAsync(
    "public read detail equals authenticated detail",
    (rng) => ({ data: dataset(rng), id: rng.bool(0.15) ? "missing" : `r${String(rng.int(14)).padStart(2, "0")}` }),
    async ({ data, id }) => {
      load(data)
      const publicResponse = await built.publicArticles.handlers.detail(built.request(`/articles/${id}`), { id })
      const privateResponse = await built.privateArticles!.handlers.detail(built.request(`/articles/${id}`, { headers: withSession }), { id })
      expect(publicResponse.status).toBe(privateResponse.status)
      const expected = await body(privateResponse)
      const actual = await body(publicResponse)
      if (privateResponse.status === 200) expect(actual).toEqual(pick(expected))
      else expect(actual).toEqual(expected)
    },
    { runs: 60, describe: ({ data, id }) => `${data.rows.length} rows, id ${id}` },
  ), 120_000)

  it("never lets a query name a field outside the projection", () => forAllAsync(
    "public read hidden field queries are refused",
    (rng) => ({ data: dataset(rng), hidden: rng.pick(HIDDEN_FIELDS), kind: rng.pick(["filter", "sort", "fields", "search"] as const), value: rng.pick(["note-1", "published", "draft", "1", "t2"]) }),
    async ({ data, hidden, kind, value }) => {
      load(data)
      const params = new URLSearchParams({ pageSize: "5" })
      if (kind === "filter") params.set("filters", JSON.stringify({ logic: "AND", conditions: [{ field: hidden, operator: "eq", value }] }))
      if (kind === "sort") params.set("sorting", JSON.stringify([{ id: hidden }]))
      if (kind === "fields") params.set("fields", `id,${hidden}`)
      if (kind === "search") params.set("filters", JSON.stringify({ logic: "AND", search: value, conditions: [] }))
      const response = await built.publicArticles.handlers.list(built.request(`/articles?${params}`))
      const text = await response.text()
      expect(text).not.toMatch(/note-\d|internalScore"?:|"tenantId"|"deletedAt"/)
      if (kind === "search") {
        // Search runs over the projected searchable columns only: whatever it matches, no row is revealed by a hidden value.
        expect([200, 400]).toContain(response.status)
        if (response.status === 200) for (const row of JSON.parse(text).rows as Row[]) expect(Object.keys(row).every((field) => (PROJECTION as readonly string[]).includes(field))).toBe(true)
        if (response.status === 200 && value !== "published" && value !== "draft") expect(JSON.parse(text).rows.every((row: Row) => String(row.title).includes(value))).toBe(true)
      } else {
        expect(response.status).toBe(400)
      }
    },
    { runs: 60, describe: ({ hidden, kind, value }) => `${kind} ${hidden}=${value}` },
  ), 120_000)
})
