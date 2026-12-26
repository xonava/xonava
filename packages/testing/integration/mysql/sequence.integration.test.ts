import { describe, expect, it } from "vitest"
import type { Connection, Pool, RowDataPacket } from "mysql2/promise"
import { DrizzleMySqlSequenceStore, MYSQL_SEQUENCE_UNALLOCATED, type DrizzleMySqlSequenceStoreOptions } from "@xonava/adapters/drizzle-mysql"
import { openMySqlFixture, useOnlyMySqlDomains } from "./database.js"

useOnlyMySqlDomains(["sequences"])
describe("sequence MySQL integration", () => {
  it("serializes concurrent allocations and restores rollback", async () => { const { pool } = await openMySqlFixture(); try { const values = await Promise.all(Array.from({ length: 20 }, async () => { const connection = await pool.getConnection(); try { await connection.beginTransaction(); const value = await new DrizzleMySqlSequenceStore(connection).next("tenant-a" as never, "invoice", "all"); await connection.commit(); return value } finally { connection.release() } })); expect(values.sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1)); const connection = await pool.getConnection(); try { await connection.beginTransaction(); expect(await new DrizzleMySqlSequenceStore(connection).next("rollback" as never, "case", "all")).toBe(1); await connection.rollback() } finally { connection.release() }; const committed = await pool.getConnection(); try { await committed.beginTransaction(); expect(await new DrizzleMySqlSequenceStore(committed).next("rollback" as never, "case", "all")).toBe(1); await committed.commit() } finally { committed.release() } } finally { await pool.end() } })

  /**
   * Round `r` of one fresh key: a first allocator takes the key and rolls back after a pause while several more first
   * allocators queue behind it, which is the interleaving that deadlocks InnoDB (1213) when the row is inserted in the
   * allocating transaction. Returns the 1213 count, the committed values and the stored counter.
   */
  async function contendedFirstAllocation(pool: Pool, round: number, options: DrizzleMySqlSequenceStoreOptions) {
    const scope = `deadlock-${round}-${Math.random().toString(36).slice(2, 8)}` as never
    const committed: number[] = []
    let deadlocks = 0
    const worker = async (index: number) => {
      await new Promise((resolve) => setTimeout(resolve, index === 0 ? 0 : 25 + index))
      const connection = await pool.getConnection()
      try {
        await connection.beginTransaction()
        try {
          const value = await new DrizzleMySqlSequenceStore(connection, options).next(scope, "invoice", "all")
          if (index === 0) { await new Promise((resolve) => setTimeout(resolve, 150)); await connection.rollback(); return }
          await connection.commit()
          committed.push(value)
        } catch (error) {
          await connection.rollback().catch(() => undefined)
          if ((error as { errno?: number }).errno === 1213) deadlocks += 1; else throw error
        }
      } finally { connection.release() }
    }
    await Promise.all(Array.from({ length: 8 }, (_, index) => worker(index)))
    const [rows] = await pool.query<RowDataPacket[]>("SELECT CAST(value AS CHAR) AS value FROM sequences WHERE scope_id = ?", [scope])
    return { deadlocks, committed: committed.sort((a, b) => a - b), stored: rows.map((row) => String(row.value)) }
  }

  it("without a provisioning connection, concurrent first allocations behind a rolled-back inserter still deadlock (the cause this guards against)", async () => {
    const { pool } = await openMySqlFixture()
    try {
      let seen = 0
      for (let round = 0; round < 30 && seen === 0; round++) seen += (await contendedFirstAllocation(pool, round, {})).deadlocks
      expect(seen).toBeGreaterThan(0)
    } finally { await pool.end() }
  })

  it("with a provisioning connection, first allocations never deadlock; committed numbers are gapless and unique and a rolled-back allocation restores the counter", async () => {
    const { pool } = await openMySqlFixture()
    try {
      for (let round = 0; round < 30; round++) {
        const outcome = await contendedFirstAllocation(pool, round, { provision: pool })
        expect(outcome.deadlocks, `round ${round}`).toBe(0)
        expect(outcome.committed, `round ${round}`).toEqual([1, 2, 3, 4, 5, 6, 7])
        expect(outcome.stored, `round ${round}`).toEqual(["7"])
      }
    } finally { await pool.end() }
  })

  it("a key whose only allocation rolled back stays unallocated: the next committed allocation is 1", async () => {
    const { pool } = await openMySqlFixture()
    try {
      const store = (connection: Connection) => new DrizzleMySqlSequenceStore(connection, { provision: pool })
      const first = await pool.getConnection()
      try { await first.beginTransaction(); expect(await store(first).next("restore" as never, "case", "all")).toBe(1); await first.rollback() } finally { first.release() }
      const [rows] = await pool.query<RowDataPacket[]>("SELECT CAST(value AS CHAR) AS value FROM sequences WHERE scope_id = 'restore'")
      expect(rows.map((row) => String(row.value))).toEqual([MYSQL_SEQUENCE_UNALLOCATED])
      const second = await pool.getConnection()
      try { await second.beginTransaction(); expect(await store(second).next("restore" as never, "case", "all")).toBe(1); expect(await store(second).next("restore" as never, "case", "all")).toBe(2); await second.commit() } finally { second.release() }
    } finally { await pool.end() }
  })
})
