import { describe, expect, it } from "vitest"
import { createExecutionDeadline } from "@xonava/core/operation"
import { assertDatasourceReadCapabilities } from "@xonava/core/persistence"
import { createMySqlReplicationLagPort, mySqlDatasourceCapabilities } from "../mysqlReadSource"

const textOf = (query: { queryChunks?: { value?: string[] }[] }): string => query.queryChunks?.map(chunk => chunk.value?.join("") ?? "").join("") ?? ""
const scripted = (rows: unknown, failFirst = false) => {
  const statements: string[] = []
  return { statements, db: { execute: async (query: never) => {
    statements.push(textOf(query))
    if (failFirst && statements.length === 1) throw new Error("You have an error in your SQL syntax")
    return rows
  } } as never }
}
const replicating = { Replica_IO_Running: "Yes", Replica_SQL_Running: "Yes", Seconds_Behind_Source: 3 }

describe("MySQL replication lag port", () => {
  it("reports a running replica's seconds behind its source in milliseconds", async () => {
    const fake = scripted([[replicating], []])
    expect(await createMySqlReplicationLagPort(fake.db, () => 9).readLag()).toEqual({ kind: "lag", lagMs: 3000, observedAtMs: 9 })
    expect(fake.statements).toEqual(["SHOW REPLICA STATUS"])
    expect(await createMySqlReplicationLagPort(scripted([[{ ...replicating, Seconds_Behind_Source: "0" }], []]).db, () => 1).readLag()).toEqual({ kind: "lag", lagMs: 0, observedAtMs: 1 })
  })
  it("accepts a bare row array result", async () => {
    expect(await createMySqlReplicationLagPort(scripted([replicating]).db, () => 2).readLag()).toEqual({ kind: "lag", lagMs: 3000, observedAtMs: 2 })
  })
  it("falls back to the pre-8.0.22 statement and column names", async () => {
    const fake = scripted([[{ Slave_IO_Running: "Yes", Slave_SQL_Running: "Yes", Seconds_Behind_Master: 2 }], []], true)
    expect(await createMySqlReplicationLagPort(fake.db, () => 1).readLag()).toEqual({ kind: "lag", lagMs: 2000, observedAtMs: 1 })
    expect(fake.statements).toEqual(["SHOW REPLICA STATUS", "SHOW SLAVE STATUS"])
  })
  it("proves nothing when the server is not a replica, replication is stopped, or the lag is NULL, negative or missing", async () => {
    const bad: unknown[] = [[], [[], []], [{ ...replicating, Replica_IO_Running: "No" }], [{ ...replicating, Replica_SQL_Running: "Connecting" }], [{ ...replicating, Seconds_Behind_Source: null }], [{ ...replicating, Seconds_Behind_Source: -1 }], [{ Replica_IO_Running: "Yes", Replica_SQL_Running: "Yes" }], [{ ...replicating, Seconds_Behind_Source: "later" }], "nope", null]
    for (const rows of bad) expect(await createMySqlReplicationLagPort(scripted(rows).db).readLag(), JSON.stringify(rows)).toEqual({ kind: "unknown" })
  })
  it("requires both replication threads to run: one running thread is not enough", async () => {
    expect(await createMySqlReplicationLagPort(scripted([{ ...replicating, Replica_SQL_Running: "No" }]).db).readLag()).toEqual({ kind: "unknown" })
    expect(await createMySqlReplicationLagPort(scripted([{ ...replicating, Replica_IO_Running: "No" }]).db).readLag()).toEqual({ kind: "unknown" })
  })
  it("fails before the I/O when the io is aborted or expired", async () => {
    const fake = scripted([replicating])
    const lag = createMySqlReplicationLagPort(fake.db)
    const controller = new AbortController()
    controller.abort()
    await expect(lag.readLag({ signal: controller.signal })).rejects.toBeInstanceOf(Error)
    await expect(lag.readLag({ deadline: createExecutionDeadline(new Date(Date.now() - 1000)) })).rejects.toBeInstanceOf(Error)
    expect(fake.statements).toEqual([])
    expect(Object.isFrozen(lag)).toBe(true)
  })
})

describe("mySqlDatasourceCapabilities", () => {
  it("a primary proves every class including transaction", () => {
    expect(mySqlDatasourceCapabilities()).toEqual({ readConsistency: ["strong", "session", "eventual", "bounded-stale", "transaction"], topology: "primary", writable: true, localTransactions: true })
    expect(assertDatasourceReadCapabilities(mySqlDatasourceCapabilities(), undefined)).toBe("primary")
  })
  it("a replica proves eventual and bounded-stale only, read-only, and needs a lag port", () => {
    expect(mySqlDatasourceCapabilities({ replica: true })).toEqual({ readConsistency: ["eventual", "bounded-stale"], topology: "replica", writable: false, localTransactions: false })
    expect(assertDatasourceReadCapabilities(mySqlDatasourceCapabilities({ replica: true }), createMySqlReplicationLagPort(scripted([]).db))).toBe("replica")
    expect(() => assertDatasourceReadCapabilities(mySqlDatasourceCapabilities({ replica: true }), undefined)).toThrow(/lag port/)
  })
})
