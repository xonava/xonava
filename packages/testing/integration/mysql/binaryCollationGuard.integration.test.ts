import { afterAll, beforeAll, describe, expect, it } from "vitest"
import mysql from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { int, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { ConfigurationError, Predicate } from "@xonava/core/domain"
import { createDrizzleMySqlRepository } from "@xonava/adapters/drizzle-mysql"
import { mysqlCertificationUrl } from "./database.js"

/** A repository with `mysqlBinaryCollation: true` verifies the schema before its first predicate query and fails closed. */
const column = (table: string) => mysqlTable(table, { id: int("id").primaryKey(), name: varchar("name", { length: 20 }) })
const entity = { name: "rows", primaryKey: "id", fields: { id: { type: "number" }, name: { type: "string" } } } as never

describe("MySQL binary collation guard", () => {
  const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
  const tables = { fw_collation_nopad: "utf8mb4_0900_bin", fw_collation_pad: "utf8mb4_bin", fw_collation_ci: "utf8mb4_0900_ai_ci" }
  beforeAll(async () => {
    for (const [table, collation] of Object.entries(tables)) {
      await pool.query(`DROP TABLE IF EXISTS ${table}`)
      await pool.query(`CREATE TABLE ${table} (id INT PRIMARY KEY, name VARCHAR(20) COLLATE ${collation}) ENGINE=InnoDB`)
      await pool.query(`INSERT INTO ${table} VALUES (1, 'a'), (2, 'A'), (3, 'a ')`)
    }
  })
  afterAll(async () => { for (const table of Object.keys(tables)) await pool.query(`DROP TABLE IF EXISTS ${table}`); await pool.end() })

  const repository = (table: string, mysqlBinaryCollation: boolean) => {
    const rows = column(table)
    return createDrizzleMySqlRepository<{ id: number; name: string }, number>({ db: drizzle(pool), table: rows, entity, columnMap: { id: rows.id, name: rows.name }, mysqlBinaryCollation })
  }

  it("runs predicates over a NO PAD binary column", async () => {
    const repo = repository("fw_collation_nopad", true)
    expect((await repo.findOneWhere!(Predicate.eq("name", "A")))?.id).toBe(2)
    expect(await repo.countUpTo!(Predicate.eq("name", "a"), 10)).toBe(1)
  })

  it("refuses a PAD SPACE binary column and a case-insensitive column on every predicate operation", async () => {
    await expect(repository("fw_collation_pad", true).findOneWhere!(Predicate.eq("name", "a"))).rejects.toThrow(/PAD SPACE/)
    const ci = repository("fw_collation_ci", true)
    await expect(ci.findOneWhere!(Predicate.eq("name", "a"))).rejects.toThrow(ConfigurationError)
    await expect(ci.deleteWhere!(Predicate.eq("name", "a"), undefined as never)).rejects.toThrow(/non-binary collation/)
  })

  it("does not check a repository that did not opt in (it compares through CONVERT, whatever the column)", async () => {
    expect((await repository("fw_collation_ci", false).findOneWhere!(Predicate.eq("name", "A")))?.id).toBe(2)
  })
})
