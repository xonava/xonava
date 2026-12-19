import { describe, expect, it } from "vitest"
import { defineEntity } from "@xonava/core/entity"
import type { EntityDescriptor, PersistenceProvider } from "@xonava/core/persistence"
import { CRUD } from "../../../adapters/src/http/crud.js"
import { allowAllAbacBundle, allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "../../../adapters/src/http/__tests__/canonicalRequest.js"

/**
 * What an offset list asks the database for. The statements asserted are the ones the adapter really issues (captured by the
 * driver's logger), so "no count statement" is a fact about the database traffic, not about a mock.
 */
export type ListTotalsDriver = {
  /** A provider on the real database whose registry maps `listTotalsDescriptor` to a table (id, grp, rank). */
  provider(): PersistenceProvider
  /** Every SQL statement the provider's database client issued since the last `reset()`. */
  statements(): readonly string[]
  reset(): void
}

type Row = { id: string; grp: string; rank: number }
export const LIST_TOTALS_ENTITY = "ltItem"
export const listTotalsDescriptor: EntityDescriptor<Row> = {
  name: LIST_TOTALS_ENTITY, primaryKey: "id",
  fields: { id: { type: "string" }, grp: { type: "string" }, rank: { type: "number" } },
}

/** A statement that counts: `count(*)` (an exact total) or the bounded probe `select 1 ... limit n`. */
export const isCountStatement = (sql: string): boolean => /count\s*\(/i.test(sql) || /select\s+(?:"?\w+"?\.)?['"`]?1['"`]?\s*(?:as\s+\S+\s+)?from/i.test(sql.replace(/\s+/g, " "))
const isPageStatement = (sql: string): boolean => /select/i.test(sql) && !isCountStatement(sql)

const CAP = 10

function handlers(driver: ListTotalsDriver, pagination: Record<string, unknown>, queryLimits?: Record<string, unknown>) {
  const moduleKey = "lt.items"
  return CRUD(defineEntity<Row, never, never>({
    moduleKey,
    entity: listTotalsDescriptor,
    entityScope: { kind: "platform", acknowledged: true },
    policy: { skipCapabilityCheck: true },
    cache: false,
    audit: false,
    routes: { create: false, update: false, delete: false },
    listDefaults: { sortColumn: "rank" },
    filterableColumns: ["grp"],
    sortableColumns: ["rank"],
    ...(queryLimits ? { queryLimits } : {}),
  } as never), {
    adapterDeps: { assertValidCsrf: () => undefined, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: ({ moduleKey: key }: { moduleKey: string }) => allowAllAbacBundle(key) },
    requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "platform", platformKey: "test" }), moduleKey),
    scope: { scope: "platform" } as const,
    createPersistence: () => driver.provider(),
    getCacheAdapter: () => Promise.reject(new Error("cache is disabled")),
    pagination,
  } as never)
}

const filterQuery = (group: string) => `filters=${encodeURIComponent(JSON.stringify({ logic: "AND", conditions: [{ field: "grp", operator: "eq", value: group }] }))}`

type Page = { rows: Row[]; rowCount?: number; rowCountCapped?: boolean; page: number; pageSize: number; pageInfo?: { kind: string; hasNextPage: boolean; hasPreviousPage: boolean } }

export function defineListTotalsSuite(label: string, driver: ListTotalsDriver): void {
  const seed = async () => {
    const repository = driver.provider().repository(listTotalsDescriptor as never) as unknown as { insert(row: Row): Promise<unknown> }
    // 25 rows in group "all"; groups g9, g10 and g11 hold one row fewer than, exactly, and one more than the cap of 10.
    for (let rank = 1; rank <= 25; rank++) await repository.insert({ id: `all-${String(rank).padStart(2, "0")}`, grp: "all", rank })
    for (const [group, size] of [["g9", CAP - 1], ["g10", CAP], ["g11", CAP + 1]] as const) {
      for (let rank = 1; rank <= size; rank++) await repository.insert({ id: `${group}-${String(rank).padStart(2, "0")}`, grp: group, rank: 100 + rank })
    }
  }
  const list = async (h: ReturnType<typeof handlers>, query: string): Promise<{ status: number; body: Page & Record<string, unknown> }> => {
    driver.reset()
    const response = await h.list(new Request(`https://example.test/items?${query}`))
    return { status: response.status, body: await response.json() as Page & Record<string, unknown> }
  }

  describe(`${label}: list totals and deep pages against the real database`, () => {
    let seeded: Promise<void> | undefined
    const ready = () => (seeded ??= seed())

    it("total none issues no count statement, omits rowCount and reports hasNextPage on every page", async () => {
      await ready()
      const h = handlers(driver, { total: "none" })
      const expected = [[1, 10, true, false], [2, 10, true, true], [3, 5, false, true], [4, 0, false, true]] as const
      for (const [page, size, hasNextPage, hasPreviousPage] of expected) {
        const { status, body } = await list(h, `${filterQuery("all")}&page=${page}&pageSize=10`)
        expect(status).toBe(200)
        expect(body.rows).toHaveLength(size)
        expect(body).not.toHaveProperty("rowCount")
        expect(body).not.toHaveProperty("rowCountCapped")
        expect(body.pageInfo).toEqual({ kind: "offset", hasNextPage, hasPreviousPage })
        // One statement: the page itself, read with its probe row. Nothing counts.
        expect(driver.statements().filter(isCountStatement)).toEqual([])
        expect(driver.statements().filter(isPageStatement)).toHaveLength(1)
      }
      // A page that ends exactly at the last row has no next page.
      const exact = await list(h, `${filterQuery("all")}&page=1&pageSize=25`)
      expect(exact.body.pageInfo).toEqual({ kind: "offset", hasNextPage: false, hasPreviousPage: false })
    })

    it("?total=none lowers an exact route to no count, and a request cannot raise a route above its setting", async () => {
      await ready()
      const exact = handlers(driver, { total: "exact" })
      const lowered = await list(exact, `${filterQuery("all")}&total=none`)
      expect(lowered.body).not.toHaveProperty("rowCount")
      expect(lowered.body.pageInfo).toMatchObject({ hasNextPage: true })
      expect(driver.statements().filter(isCountStatement)).toEqual([])
      const none = handlers(driver, { total: "none" })
      const raised = await list(none, `${filterQuery("all")}&total=exact`)
      expect(raised.body).not.toHaveProperty("rowCount")
      expect(driver.statements().filter(isCountStatement)).toEqual([])
      const refused = await list(exact, "total=everything")
      expect(refused.status).toBe(400)
    })

    it("a bounded total counts at most the cap: cap - 1, cap and cap + 1 matching rows", async () => {
      await ready()
      const h = handlers(driver, { total: "bounded", totalCap: CAP })
      const expectations = [["g9", CAP - 1, false], ["g10", CAP, false], ["g11", CAP, true]] as const
      for (const [group, rowCount, capped] of expectations) {
        const { status, body } = await list(h, `${filterQuery(group)}&pageSize=5`)
        expect(status).toBe(200)
        expect(body.rowCount).toBe(rowCount)
        expect(body.rowCountCapped).toBe(capped)
        // The count is the bounded probe, never COUNT(*): one probe and one page query.
        expect(driver.statements().filter((sql) => /count\s*\(/i.test(sql))).toEqual([])
        expect(driver.statements().filter(isCountStatement)).toHaveLength(1)
        expect(driver.statements().filter(isPageStatement)).toHaveLength(1)
      }
    })

    it("none, bounded and exact describe the same pages on the real database", async () => {
      await ready()
      const exact = handlers(driver, { total: "exact" })
      const bounded = handlers(driver, { total: "bounded", totalCap: CAP })
      const none = handlers(driver, { total: "none" })
      for (const group of ["all", "g9", "g10", "g11"]) {
        for (const pageSize of [1, 4, 10, 30]) {
          for (let page = 1; page <= 4; page++) {
            const query = `${filterQuery(group)}&page=${page}&pageSize=${pageSize}`
            const e = (await list(exact, query)).body
            const b = (await list(bounded, query)).body
            const n = (await list(none, query)).body
            const label = `${group} page ${page} of ${pageSize}`
            expect(n.rows.map((row) => row.id), label).toEqual(e.rows.map((row) => row.id))
            expect(b.rows.map((row) => row.id), label).toEqual(e.rows.map((row) => row.id))
            expect(n.pageInfo?.hasNextPage, label).toBe(page * pageSize < e.rowCount!)
            expect(b.rowCount, label).toBe(Math.min(e.rowCount!, CAP))
            expect(b.rowCountCapped, label).toBe(e.rowCount! > CAP)
          }
        }
      }
    })

    it("an exact total counts every match with COUNT and is unchanged", async () => {
      await ready()
      const h = handlers(driver, { total: "exact" })
      const { body } = await list(h, `${filterQuery("all")}&pageSize=5&page=2`)
      expect(body.rowCount).toBe(25)
      expect(body).not.toHaveProperty("rowCountCapped")
      expect(driver.statements().filter((sql) => /count\s*\(/i.test(sql))).toHaveLength(1)
    })

    it("queryLimits.maxCount shares the one bounded count: a list runs at most one count statement", async () => {
      await ready()
      for (const total of ["bounded", "exact", "none"] as const) {
        const h = handlers(driver, { total, totalCap: CAP }, { maxCount: 40 })
        const { status } = await list(h, filterQuery("all"))
        expect(status).toBe(200)
        expect(driver.statements().filter(isCountStatement)).toHaveLength(1)
      }
      const small = handlers(driver, { total: "bounded" }, { maxCount: 20 })
      const refused = await list(small, filterQuery("all"))
      expect(refused.status).toBe(400)
      expect(driver.statements().filter(isPageStatement)).toEqual([])
    })

    it("refuses an offset page deeper than maxOffset and reads nothing", async () => {
      await ready()
      const h = handlers(driver, { total: "none", maxOffset: 20 })
      expect((await list(h, "page=3&pageSize=10")).status).toBe(200)
      driver.reset()
      const deep = await list(h, "page=4&pageSize=10")
      expect(deep.status).toBe(400)
      expect(driver.statements()).toEqual([])
    })
  })
}
