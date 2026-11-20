import { afterAll, beforeAll, describe, expect, it } from "vitest"
import mysql from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { MySqlDialect } from "drizzle-orm/mysql-core"
import { CacheAdapterError } from "@xonava/core/cache"
import { ConfigurationError } from "@xonava/core/domain"
import { DrizzleMySqlEntityRegistry, createDrizzleMySqlPersistenceProvider } from "../drizzlePersistenceProvider"
import { MySqlTagGenerationStore } from "../mysqlTagGenerationStore"
import type { MySqlDatabaseLike } from "../drizzleRepository"

// The joined store runs on a business transaction's connection, so these cases need a real MySQL server: they run when
// FRAMEWORK_TEST_MYSQL_URL names one (the local certification database) and are skipped otherwise.
const url = process.env.FRAMEWORK_TEST_MYSQL_URL
const TABLE = `joined_tag_generations_${process.pid}`

describe.skipIf(!url)("MySQL tag generation store joined to a business transaction", () => {
  const pool = url ? mysql.createPool({ uri: url, connectionLimit: 16 }) : (undefined as never)
  const provider = url ? createDrizzleMySqlPersistenceProvider({ db: drizzle(pool) as unknown as MySqlDatabaseLike, registry: new DrizzleMySqlEntityRegistry() }) : (undefined as never)
  const store = new MySqlTagGenerationStore(pool, TABLE)

  beforeAll(async () => {
    await pool.query(`DROP TABLE IF EXISTS \`${TABLE}\``)
    await pool.query(`CREATE TABLE \`${TABLE}\` (scope VARCHAR(256) PRIMARY KEY, generation BIGINT NOT NULL) ENGINE=InnoDB`)
  })
  afterAll(async () => {
    await pool.query(`DROP TABLE IF EXISTS \`${TABLE}\``)
    await pool.end()
  })

  const reset = async (tag: string) => { await pool.query(`DELETE FROM \`${TABLE}\` WHERE scope=?`, [tag]) }

  it("rollback of the business transaction leaves the generation unchanged", async () => {
    await reset("rolled")
    await expect(provider.runInTransaction(async (scoped) => {
      expect(await store.joinTransaction(scoped).advanceTagGeneration("rolled")).toBe("1")
      throw new Error("business failure after the advance")
    })).rejects.toThrow()
    expect(await store.getTagGeneration("rolled")).toBe("0")
    expect((await pool.query(`SELECT COUNT(*) AS n FROM \`${TABLE}\` WHERE scope=?`, ["rolled"]))[0]).toEqual([{ n: 0 }])
  })

  it("rollback of an advance on an existing row restores its previous value", async () => {
    await reset("existing")
    await store.advanceTagGeneration("existing")
    await expect(provider.runInTransaction(async (scoped) => {
      await store.joinTransaction(scoped).advanceTagGeneration("existing")
      throw new Error("rolled back")
    })).rejects.toThrow()
    expect(await store.getTagGeneration("existing")).toBe("1")
  })

  it("commit advances the generation exactly once and returns the committed value", async () => {
    await reset("committed")
    const advanced = await provider.runInTransaction(async (scoped) => store.joinTransaction(scoped).advanceTagGeneration("committed"))
    expect(advanced).toBe("1")
    expect(await store.getTagGeneration("committed")).toBe("1")
  })

  it("is invisible to other connections until the business transaction commits", async () => {
    await reset("visibility")
    let seenOutside: string | undefined
    let seenInside: string | undefined
    await provider.runInTransaction(async (scoped) => {
      const joined = store.joinTransaction(scoped)
      await joined.advanceTagGeneration("visibility")
      seenInside = await joined.getTagGeneration("visibility")
      seenOutside = await store.getTagGeneration("visibility")
    })
    expect(seenInside).toBe("1")
    expect(seenOutside).toBe("0")
    expect(await store.getTagGeneration("visibility")).toBe("1")
  })

  it("loses no advance when eight joined transactions advance one tag concurrently", async () => {
    await reset("hot")
    const advanced = await Promise.all(Array.from({ length: 8 }, () =>
      provider.runInTransaction(async (scoped) => store.joinTransaction(scoped).advanceTagGeneration("hot"))))
    expect(new Set(advanced).size).toBe(8)
    expect(advanced.map(Number).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(await store.getTagGeneration("hot")).toBe("8")
  })

  it("reads zero for a tag that has no row, on the transaction's session", async () => {
    await reset("absent")
    const read = await provider.runInTransaction(async (scoped) => store.joinTransaction(scoped).getTagGeneration("absent"))
    expect(read).toBe("0")
    expect(await store.getTagGeneration("absent")).toBe("0")
  })

  it("keeps the standalone store working beside joined advances on the same tag", async () => {
    await reset("mixed")
    await store.advanceTagGeneration("mixed")
    await provider.runInTransaction(async (scoped) => { await store.joinTransaction(scoped).advanceTagGeneration("mixed") })
    expect(await store.advanceTagGeneration("mixed")).toBe("3")
  })
})

describe("MySQL tag generation store joined to a transaction: statements", () => {
  // A transaction session that records every statement it runs. The root database must never run a joined statement.
  function scriptedTransaction(generation: number | string = 5, fail?: Error) {
    const executed: { sql: string; params: unknown[] }[] = []
    const tx = {
      execute: async (query: unknown) => {
        const rendered = new MySqlDialect().sqlToQuery(query as never)
        executed.push({ sql: rendered.sql, params: rendered.params })
        if (fail) throw fail
        return rendered.sql.startsWith("SELECT LAST_INSERT_ID") || rendered.sql.startsWith("SELECT generation") ? [[{ generation }], undefined] : [{ affectedRows: 1 }, undefined]
      },
    }
    const root = { transaction: async (work: (session: unknown) => Promise<unknown>) => work(tx), execute: async () => { throw new Error("the root database must not run a joined statement") } }
    const provider = createDrizzleMySqlPersistenceProvider({ db: root as unknown as MySqlDatabaseLike, registry: new DrizzleMySqlEntityRegistry() })
    return { provider, executed }
  }
  const pool = { query: async () => { throw new Error("the pool must not run a joined statement") }, getConnection: async () => { throw new Error("no connection may be opened") } }

  it("advances on the transaction's session with the standalone statements and returns the generation read back", async () => {
    const scripted = scriptedTransaction(5)
    const result = await scripted.provider.runInTransaction(async (scoped) => new MySqlTagGenerationStore(pool as never, "gens").joinTransaction(scoped).advanceTagGeneration("t1"))
    expect(result).toBe("5")
    expect(scripted.executed).toEqual([
      { sql: "INSERT INTO `gens`(scope,generation) VALUES(?,LAST_INSERT_ID(1)) ON DUPLICATE KEY UPDATE generation=LAST_INSERT_ID(generation+1)", params: ["t1"] },
      { sql: "SELECT LAST_INSERT_ID() generation", params: [] },
    ])
  })

  it("reads a generation on the transaction's session, defaulting to zero", async () => {
    const scripted = scriptedTransaction(9)
    const read = await scripted.provider.runInTransaction(async (scoped) => new MySqlTagGenerationStore(pool as never, "gens").joinTransaction(scoped).getTagGeneration("t2"))
    expect(read).toBe("9")
    expect(scripted.executed).toEqual([{ sql: "SELECT generation FROM `gens` WHERE scope=?", params: ["t2"] }])
  })

  it("wraps a failing statement in CacheAdapterError, leaving the rollback to the business transaction", async () => {
    const cause = new Error("lock wait timeout")
    const scripted = scriptedTransaction(1, cause)
    // The provider re-wraps an error that escapes its work, so the store's own error is captured inside the work.
    let failure: unknown
    await scripted.provider.runInTransaction(async (scoped) => {
      failure = await new MySqlTagGenerationStore(pool as never, "gens").joinTransaction(scoped).advanceTagGeneration("t3").then(() => null, (error: unknown) => error)
    })
    expect(failure).toBeInstanceOf(CacheAdapterError)
    expect((failure as CacheAdapterError).operation).toBe("advanceTagGeneration")
    expect((failure as CacheAdapterError).cause).toBe(cause)
  })

  it("refuses to join a provider that is not a MySQL transaction", () => {
    expect(() => new MySqlTagGenerationStore(pool as never, "gens").joinTransaction({} as never)).toThrow(ConfigurationError)
  })
})
