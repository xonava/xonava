import { describe, expect, it } from "vitest"
import type { SQL } from "drizzle-orm"
import { int, MySqlDialect, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { Predicate, type PredicateNode } from "@xonava/core/domain"
import { createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry } from ".."

const table = mysqlTable("t", { id: varchar("id", { length: 50 }).primaryKey(), tenantId: varchar("tenant_id", { length: 50 }), name: varchar("name", { length: 50 }), count: int("count") })

/** The WHERE of the candidate lookup `updateOneWhere` runs before it updates. */
async function lookup(filter: PredicateNode): Promise<{ sql: string; params: unknown[] }> {
  let where: SQL | undefined
  const db = { select: () => ({ from: () => ({ where: (condition: SQL) => { where = condition; return { limit: async () => [] } } }) }) }
  const provider = createDrizzleMySqlPersistenceProvider({ db: db as never, registry: new DrizzleMySqlEntityRegistry().register({ name: "t", fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" }, count: { type: "number" } } }, table, { id: table.id, tenantId: table.tenantId, name: table.name, count: table.count }) })
  await provider.repository({ name: "t" } as never).updateOneWhere!(filter, { name: "n" } as never, {} as never)
  return new MySqlDialect().sqlToQuery(where!)
}
const NATIVE = "`t`.`id` = ?"

describe("updateOneWhere candidate lookup", () => {
  it("also compares a pinned primary key natively, so an index serves it", async () => {
    for (const filter of [Predicate.eq("id", "a"), Predicate.and(Predicate.eq("tenantId", "x"), Predicate.and(Predicate.eq("id", "a")))]) {
      const query = await lookup(filter)
      expect(query.sql).toContain(NATIVE)
      expect(query.sql).toContain("CONVERT(`t`.`id` USING utf8mb4)")
      expect(query.params[0]).toBe("a")
    }
  })

  it("adds nothing when the filter does not require one value of the key", async () => {
    for (const filter of [Predicate.eq("name", "a"), Predicate.neq("id", "a"), Predicate.in("id", ["a"]), Predicate.or(Predicate.eq("id", "a"), Predicate.eq("name", "a")), Predicate.not(Predicate.eq("id", "a")), Predicate.and(Predicate.eq("name", "a"), Predicate.isNull("id"))]) {
      expect((await lookup(filter)).sql).not.toContain(NATIVE)
    }
  })
})
