import { describe, expect, it } from "vitest"
import { PgDialect } from "drizzle-orm/pg-core"
import type { SQL } from "drizzle-orm"
import { isSavepointRollbackFailure } from "@xonava/core/persistence"
import { runDrizzleSavepoint, type SavepointExecutor } from "../savepoint"

const dialect = new PgDialect()
const text = (query: SQL): string => dialect.sqlToQuery(query).sql

function executor(failOn?: RegExp, failure: unknown = new Error("statement failed")) {
  const statements: string[] = []
  const db: SavepointExecutor = {
    async execute(query) {
      const statement = text(query)
      statements.push(statement)
      if (failOn?.test(statement)) throw failure
      return undefined
    },
  }
  return { db, statements }
}

describe("runDrizzleSavepoint", () => {
  it("opens, runs the work and releases the savepoint under one unique name", async () => {
    const { db, statements } = executor()
    expect(await runDrizzleSavepoint(db, "postgresql", async () => "done")).toBe("done")
    expect(statements).toHaveLength(2)
    const name = /^SAVEPOINT (xonava_sp_\d+)$/.exec(statements[0]!)?.[1]
    expect(name).toBeDefined()
    expect(statements[1]).toBe(`RELEASE SAVEPOINT ${name}`)
    const second = executor()
    await runDrizzleSavepoint(second.db, "postgresql", async () => undefined)
    expect(second.statements[0]).not.toBe(statements[0])
  })

  it("rolls back, releases and rethrows the same error when the work fails", async () => {
    const { db, statements } = executor()
    const boom = new Error("boom")
    await expect(runDrizzleSavepoint(db, "postgresql", async () => { throw boom })).rejects.toBe(boom)
    expect(statements.map(s => s.split(" ").slice(0, 3).join(" "))).toEqual(["SAVEPOINT xonava_sp_" + /\d+/.exec(statements[0]!)![0], "ROLLBACK TO SAVEPOINT", "RELEASE SAVEPOINT xonava_sp_" + /\d+/.exec(statements[0]!)![0]].map(s => s.trim()))
  })

  it("rolls back and throws the release error when the release fails, never reporting success", async () => {
    const { db, statements } = executor(/^RELEASE/ )
    // The first RELEASE fails; the one after the rollback fails too, so the transaction cannot be proven usable.
    const error = await runDrizzleSavepoint(db, "postgresql", async () => "lost").catch((e: unknown) => e)
    expect(isSavepointRollbackFailure(error)).toBe(true)
    expect(statements.some(s => s.startsWith("ROLLBACK TO SAVEPOINT"))).toBe(true)
  })

  it("rethrows the release error when the rollback after it succeeds", async () => {
    const release = new Error("release failed")
    let releases = 0
    const statements: string[] = []
    const db: SavepointExecutor = {
      async execute(query) {
        const statement = text(query)
        statements.push(statement)
        if (statement.startsWith("RELEASE") && ++releases === 1) throw release
        return undefined
      },
    }
    await expect(runDrizzleSavepoint(db, "postgresql", async () => "lost")).rejects.toBe(release)
    expect(statements.filter(s => s.startsWith("ROLLBACK TO"))).toHaveLength(1)
  })

  it("throws the branded rollback failure, keeping the original classification, when the rollback fails", async () => {
    const { db } = executor(/^ROLLBACK/, new Error("connection lost"))
    const deadlock = Object.assign(new Error("deadlock detected"), { code: "40P01" })
    const error = await runDrizzleSavepoint(db, "postgresql", async () => { throw deadlock }).catch((e: unknown) => e)
    expect(isSavepointRollbackFailure(error)).toBe(true)
    expect((error as { classification?: string }).classification).toBe("deadlock")
    expect((error as { cause?: unknown }).cause).toBeInstanceOf(Error)
  })

  it("refuses an aborted io before any statement", async () => {
    const { db, statements } = executor()
    const controller = new AbortController()
    controller.abort()
    await expect(runDrizzleSavepoint(db, "postgresql", async () => 1, { signal: controller.signal })).rejects.toBeDefined()
    expect(statements).toEqual([])
  })
})
