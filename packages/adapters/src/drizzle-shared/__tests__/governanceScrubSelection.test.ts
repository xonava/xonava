import { drizzle } from "drizzle-orm/d1"
import { sqliteTable, text } from "drizzle-orm/sqlite-core"
import { describe, expect, it } from "vitest"
import { createFakeD1 } from "../../__tests__/support/fakeD1"
import { createDrizzleD1GovernanceScrubber, d1GovernanceScrubTables } from "../../drizzle-d1"
import { createD1FrameworkSchema } from "../../drizzle-d1/schema"
import { domainStatements } from "../../drizzle-d1/__tests__/sqliteFixture"

const schema = createD1FrameworkSchema()
const tables = d1GovernanceScrubTables(schema)
const request = { tenantId: "t1", resources: [], terms: ["u1"] } as never

function database(...domains: string[]) {
  const binding = createFakeD1()
  for (const domain of domains) for (const statement of domainStatements(domain)) binding.sqlite.exec(statement)
  const jobs = (id: string) => binding.sqlite.exec(`INSERT INTO jobs (id, job_type, job_version, tenant_id, scope, payload, status, run_at, idempotency_scope, fingerprint, created_at) VALUES ('${id}', 't', 1, 't1', 'tenant', '{"by":"u1"}', 'pending', 0, 's', 'f', 0)`)
  return { sqlite: binding.sqlite, db: drizzle(binding as never), jobs }
}

describe("the erasure scrubber and the recorded domains", () => {
  it("leaves out the tables of domains the database does not hold, and scrubs the others", async () => {
    const { db, sqlite, jobs } = database("base", "legal-holds", "jobs")
    jobs("j1")
    expect(await createDrizzleD1GovernanceScrubber(db, tables).scrub(request)).toEqual({ jobs: 1 })
    expect(JSON.stringify(sqlite.prepare("SELECT payload FROM jobs").all())).not.toContain("u1")
  })

  it("refuses when a recorded domain's table was not given", async () => {
    const { db, jobs, sqlite } = database("base", "legal-holds", "jobs")
    jobs("j1")
    const { jobs: _left, ...rest } = tables
    await expect(createDrizzleD1GovernanceScrubber(db, rest).scrub(request)).rejects.toThrow("was not given the table jobs, but this database holds the domain jobs")
    expect(JSON.stringify(sqlite.prepare("SELECT payload FROM jobs").all())).toContain("u1")
  })

  it("fails when a recorded table is gone, instead of taking the failure for a missing domain", async () => {
    const { db, sqlite } = database("base", "legal-holds", "jobs")
    sqlite.exec("DROP TABLE jobs")
    await expect(createDrizzleD1GovernanceScrubber(db, tables).scrub(request)).rejects.toThrow("The table jobs does not exist")
  })

  it("refuses a database without any record of a domain, and one without the version table", async () => {
    const old = database("base")
    old.sqlite.exec("DELETE FROM xonava_schema_version")
    old.sqlite.exec("INSERT INTO xonava_schema_version VALUES ('0001_framework', 0)")
    await expect(createDrizzleD1GovernanceScrubber(old.db, tables).scrub(request)).rejects.toThrow("found no recorded domain")
    await expect(createDrizzleD1GovernanceScrubber(database().db, tables).scrub(request)).rejects.toThrow("The table xonava_schema_version does not exist")
  })

  it("always scrubs a table under a name of the application's own", async () => {
    const { db } = database("base")
    const own = { ...tables, serviceAccounts: sqliteTable("my_accounts", { id: text("id") }) }
    await expect(createDrizzleD1GovernanceScrubber(db, own).scrub(request)).rejects.toThrow()
    expect(await createDrizzleD1GovernanceScrubber(db, tables).scrub(request)).toEqual({})
  })
})
