import { describe, expect, it } from "vitest"
import { DrizzleMySqlJobStore } from "../../drizzle-mysql/drizzleJobStore"
import { DrizzleMySqlWorkflowStore } from "../../drizzle-mysql/drizzleWorkflowStore"
import { DrizzlePgWorkflowStore } from "../../drizzle-pg/drizzleWorkflowStore"
import { createScriptedMySqlPool, createScriptedPgPool } from "../../__tests__/support/scriptedPool"
import { AUTHORITY_GAP_PROBE_LIMIT } from "../executionAuthority"

const squash = (sql: string) => sql.replace(/\s+/g, " ")

describe("authority-gap probe", () => {
  it("is bounded: the count reads at most AUTHORITY_GAP_PROBE_LIMIT rows, whatever the backlog", async () => {
    expect(AUTHORITY_GAP_PROBE_LIMIT).toBe(1000)
    const limit = `LIMIT ${AUTHORITY_GAP_PROBE_LIMIT}) AS authority_gap`
    const mysqlJobs = createScriptedMySqlPool(() => [{ waiting: "1000" }])
    expect(await new DrizzleMySqlJobStore(mysqlJobs.pool as never).countWithoutAuthority({ requester: { scope: "system" } })).toBe(1000)
    expect(squash(mysqlJobs.calls[0]!.sql)).toMatch(/^SELECT COUNT\(\*\) AS waiting FROM \(SELECT 1 FROM `jobs` WHERE .* AND authority IS NULL LIMIT 1000\) AS authority_gap$/)
    const mysqlWorkflows = createScriptedMySqlPool(() => [{ waiting: "2" }])
    expect(await new DrizzleMySqlWorkflowStore(mysqlWorkflows.pool as never).countWithoutAuthority()).toBe(2)
    expect(squash(mysqlWorkflows.calls[0]!.sql)).toContain(limit)
    const pgWorkflows = createScriptedPgPool(() => ({ rows: [{ waiting: "0" }] }) as never)
    expect(await new DrizzlePgWorkflowStore(pgWorkflows.pool as never).countWithoutAuthority()).toBe(0)
    expect(squash(pgWorkflows.calls[0]!.sql)).toContain(limit)
  })
})
