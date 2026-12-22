import { describe, expect, it } from "vitest"
import { WALK_CHUNK, groupPriorities, tenantPairs, type WalkRows } from "../fairWalk"

interface Entry { tenant_id: string; priority: number; due: number }
const NOW = new Date("2026-01-01T00:00:00.000Z")

/** An index in (tenant, priority, run_at) order that answers the walk's statements from their parameters, as the database would. */
function index(entries: readonly Entry[]) {
  const sorted = [...entries].sort((a, b) => (a.tenant_id < b.tenant_id ? -1 : a.tenant_id > b.tenant_id ? 1 : a.priority - b.priority || b.due - a.due))
  const statements: { sql: string; params: unknown[] }[] = []
  const query: WalkRows = async (sql, params) => {
    statements.push({ sql, params })
    const rest = params.slice(1)
    const take = () => rest.shift()
    const through = sql.includes("tenant_id<=?") ? (take() as string) : undefined
    const only = /tenant_id=\?(?! AND priority)/.test(sql) && !sql.includes("IS NULL") ? (take() as string) : undefined
    let keep: (entry: Entry) => boolean = () => true
    if (sql.includes("tenant_id>? OR")) { const tenant = take() as string; take(); const priority = take() as number; keep = (e) => e.tenant_id > tenant || (e.tenant_id === tenant && e.priority > priority) }
    else if (sql.includes("tenant_id>?")) { const tenant = take() as string; keep = (e) => e.tenant_id > tenant }
    else if (sql.includes("priority>?")) { const priority = take() as number; keep = (e) => e.priority > priority }
    return sorted.filter((e) => keep(e) && (through === undefined || e.tenant_id <= through) && (only === undefined || e.tenant_id === only)).slice(0, WALK_CHUNK) as unknown as Record<string, unknown>[]
  }
  return { query, statements }
}
const many = (count: number, tenant_id: string, priority: number, due: number): Entry[] => Array.from({ length: count }, () => ({ tenant_id, priority, due }))
const collect = async <T>(walk: AsyncGenerator<T>): Promise<T[]> => { const out: T[] = []; for await (const value of walk) out.push(value); return out }

describe("the MySQL index walk", () => {
  const entries = [...many(3 * WALK_CHUNK, "a", 0, 0), ...many(2, "a", 5, 1), ...many(2 * WALK_CHUNK, "b", 1, 1), ...many(1, "c", 0, 0), ...many(1, "d", 2, 1)]

  it("yields each due pair once, in order, reading one chunk for a pair however large it is", async () => {
    const { query, statements } = index(entries)
    expect(await collect(tenantPairs(query, "jobs", NOW, {}))).toEqual([{ tenant: "a", priority: 5 }, { tenant: "b", priority: 1 }, { tenant: "d", priority: 2 }])
    // One chunk lands in the future backlog of a, one in b's backlog, and one holds the rest: not one per job.
    expect(statements).toHaveLength(3)
    for (const statement of statements) {
      expect(statement.sql).toContain(`ORDER BY tenant_id,priority,run_at LIMIT ${WALK_CHUNK}`)
      expect(statement.params[0]).toBe(NOW)
    }
  })

  it("starts after a tenant, stops at another and keeps to one", async () => {
    expect(await collect(tenantPairs(index(entries).query, "jobs", NOW, { after: "a" }))).toEqual([{ tenant: "b", priority: 1 }, { tenant: "d", priority: 2 }])
    expect(await collect(tenantPairs(index(entries).query, "jobs", NOW, { through: "b" }))).toEqual([{ tenant: "a", priority: 5 }, { tenant: "b", priority: 1 }])
    expect(await collect(tenantPairs(index(entries).query, "jobs", NOW, { only: "d" }))).toEqual([{ tenant: "d", priority: 2 }])
    expect(await collect(tenantPairs(index([]).query, "jobs", NOW, {}))).toEqual([])
  })

  it("yields a group's due priorities above the one given", async () => {
    const group = { where: "j.tenant_id=?", params: ["a"] }
    const own = entries.filter((entry) => entry.tenant_id === "a").map((entry) => ({ ...entry }))
    const answer = (after: number | undefined) => {
      const { query } = index(own)
      return collect(groupPriorities(async (sql, params) => query(sql.replace("j.tenant_id=?", "1=1"), [params[0], ...params.slice(2)]), "jobs", NOW, group, after))
    }
    expect(await answer(undefined)).toEqual([5])
    expect(await answer(0)).toEqual([5])
    expect(await answer(5)).toEqual([])
  })
})
