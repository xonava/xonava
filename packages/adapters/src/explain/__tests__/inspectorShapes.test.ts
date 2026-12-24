import { describe, expect, it } from "vitest"
import { createMySqlInspector, createPgInspector } from "../inspector"

function pgPool(version: string, fail?: string) {
  const log: string[] = []
  return {
    log,
    pool: { connect: async () => ({
      release: () => { log.push("release") },
      query: async (text: string) => {
        log.push(text)
        if (fail !== undefined && text.startsWith(fail)) throw new Error("no")
        return { rows: text === "SHOW server_version_num" ? [{ server_version_num: version }] : [{ "QUERY PLAN": [{ Plan: { "Node Type": "Seq Scan", "Relation Name": "t", Schema: "s" } }] }] }
      },
    }) },
  }
}

describe("createPgInspector.explainGeneric", () => {
  it("asks PostgreSQL 16 for a generic plan in a read-only transaction", async () => {
    const world = pgPool("160000")
    const plan = await createPgInspector(world.pool).explainGeneric!("select a from s.t where b = $1", 1)
    expect(plan.accesses[0]).toMatchObject({ table: "t", schema: "s", kind: "full-scan" })
    expect(world.log).toEqual(["BEGIN READ ONLY", "SET LOCAL statement_timeout = 10000", "SHOW server_version_num", "EXPLAIN (GENERIC_PLAN, VERBOSE, FORMAT JSON) select a from s.t where b = $1", "ROLLBACK", "release"])
  })

  it.each([[2, "(NULL, NULL)"], [0, ""]])("plans a prepared statement before 16 with %i arguments, and frees it on the same connection", async (count, args) => {
    const world = pgPool("150004")
    await createPgInspector(world.pool).explainGeneric!("select 1 from t", count)
    expect(world.log.slice(3)).toEqual(["SET LOCAL plan_cache_mode = force_generic_plan", "PREPARE xonava_explain AS select 1 from t", `EXPLAIN (VERBOSE, FORMAT JSON) EXECUTE xonava_explain${args}`, "ROLLBACK", "DEALLOCATE xonava_explain", "release"])
  })

  it("rolls back and releases when the plan fails, and frees only what it prepared", async () => {
    const planned = pgPool("150004", "EXPLAIN")
    await expect(createPgInspector(planned.pool).explainGeneric!("select 1 from t", 0)).rejects.toThrow("no")
    expect(planned.log.slice(-3)).toEqual(["ROLLBACK", "DEALLOCATE xonava_explain", "release"])
    const prepared = pgPool("150004", "PREPARE")
    await expect(createPgInspector(prepared.pool).explainGeneric!("select 1 from t", 0)).rejects.toThrow("no")
    expect(prepared.log.slice(-2)).toEqual(["ROLLBACK", "release"])
  })
})

describe("createMySqlInspector on a write", () => {
  function mysqlPool(code: string) {
    const log: string[] = []
    let readOnly = false
    return {
      log,
      pool: { getConnection: async () => ({
        release: () => { log.push("release") },
        query: async (text: string) => {
          log.push(text)
          if (text.startsWith("START TRANSACTION")) readOnly = text.endsWith("READ ONLY")
          if (text.startsWith("EXPLAIN") && readOnly) throw Object.assign(new Error("read only"), { code })
          return [[{ table: "t", type: "ALL", key: null, rows: 5 }]]
        },
      }) },
    }
  }

  it("plans it in a rolled back transaction after MySQL refused the read-only one", async () => {
    const world = mysqlPool("ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION")
    expect((await createMySqlInspector(world.pool).explain("delete from t where a = ?", ["1"])).accesses).toHaveLength(1)
    expect(world.log).toEqual(["START TRANSACTION READ ONLY", "EXPLAIN delete from t where a = ?", "ROLLBACK", "release", "START TRANSACTION", "EXPLAIN delete from t where a = ?", "ROLLBACK", "release"])
  })

  it.each([["ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION", "select a from t"], ["ER_PARSE_ERROR", "delete from t"]])("never leaves read-only for %s on %s", async (code, sql) => {
    const world = mysqlPool(code)
    await expect(createMySqlInspector(world.pool).explain(sql, [])).rejects.toMatchObject({ code })
    expect(world.log).not.toContain("START TRANSACTION")
  })
})
