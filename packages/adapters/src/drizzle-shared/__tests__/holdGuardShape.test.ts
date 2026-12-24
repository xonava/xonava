import { encodeExecutionScopeId } from "@xonava/core/domain"
import { sql } from "drizzle-orm"
import { PgDialect, pgTable, text } from "drizzle-orm/pg-core"
import { describe, expect, it } from "vitest"
import { notHeld, pgHoldTables, tenantNotHeld } from "../holdGuard"

/**
 * The shape decides the cost. An OR inside the subquery makes the database compare every active hold with every row (a prune of 100
 * jobs took 288 ms beside 5,000 holds, and 1.4 ms in this shape), and a mode check outside a SELECT of its own runs once per row.
 */
const tables = pgHoldTables("app")
const jobs = pgTable("jobs", { id: text("id").primaryKey(), tenantId: text("tenant_id") })
const render = (value: Parameters<PgDialect["sqlToQuery"]>[0]): string => new PgDialect().sqlToQuery(sql`${value}`).sql
/** What every tenant scope id starts with, and no other scope id does. */
const TENANT_SCOPE = encodeExecutionScopeId({ kind: "tenant", tenantId: "x" }).slice(0, 30)
const ACTIVE = "SELECT 1 FROM app.governance_holds h WHERE h.released_at IS NULL"

describe("hold guard shape", () => {
  it.each([
    ["drizzle tenant", () => render(tenantNotHeld(tables, jobs.tenantId, false)), 'h.tenant_id = "jobs"."tenant_id"', '"jobs"."tenant_id" IS NOT NULL'],
    ["text tenant", () => notHeld(tables, { tenant: "j.tenant_id" }, false), "h.tenant_id = j.tenant_id", "j.tenant_id IS NOT NULL"],
    ["text scope", () => notHeld(tables, { scope: "k.scope_id" }, false), "h.scope_id = k.scope_id", `k.scope_id LIKE '${TENANT_SCOPE}%'`],
  ])("%s: looks up the row's own holds by equality, and reads every hold only for a row that names none", (_name, text, own, named) => {
    expect(text()).toBe(`(NOT EXISTS (${ACTIVE} AND ${own}) AND (${named} OR NOT EXISTS (${ACTIVE})))`)
  })

  it("reads the transaction mode in a SELECT of its own", () => {
    expect(notHeld(tables, "any")).toMatch(/^\(\(SELECT CASE WHEN current_setting\('transaction_isolation'\) .* END\) AND NOT EXISTS/)
  })

  it.each([{ tenant: "tenant_id" }, { scope: "scope_id" }])("refuses a bare column, which would name the holds table itself: %o", (row) => {
    expect(() => notHeld(tables, row, false)).toThrow("unqualified hold column")
  })
})
