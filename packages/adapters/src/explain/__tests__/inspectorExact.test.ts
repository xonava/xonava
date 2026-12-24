import { describe, expect, it } from "vitest"
import { createD1Inspector, createMySqlInspector, createPgInspector, DEFAULT_EXPLAIN_MIN_ROWS, readMySqlPlan, readPgPlan, readSqlitePlan, runExplain } from ".."

function pgPool(answer: (text: string) => Record<string, unknown>[], failOn?: string) {
  const log: string[] = []
  const pool = { connect: async () => { log.push("connect"); return { query: async (text: string, values?: unknown[]) => { log.push(values === undefined ? text : `${text} ${JSON.stringify(values)}`); if (failOn !== undefined && text.includes(failOn)) throw new Error("boom"); return { rows: answer(text) } }, release: () => { log.push("release") } } } }
  return { pool, log }
}

describe("PostgreSQL inspector", () => {
  const plan = [{ "QUERY PLAN": [{ Plan: { "Node Type": "Seq Scan", "Relation Name": "t", "Plan Rows": 3 } }] }]
  it("plans in a read-only transaction that is always rolled back, with the parameters and without ANALYZE", async () => {
    const { pool, log } = pgPool(() => plan as never)
    const result = await createPgInspector(pool).explain("SELECT * FROM t WHERE a = $1", [7])
    expect(result.accesses).toHaveLength(1)
    expect(log).toEqual(["connect", "BEGIN READ ONLY", 'EXPLAIN (VERBOSE, FORMAT JSON) SELECT * FROM t WHERE a = $1 [7]', "ROLLBACK", "release"])
  })
  it("rolls back and releases when the plan fails, and rethrows the failure", async () => {
    const { pool, log } = pgPool(() => [], "EXPLAIN")
    await expect(createPgInspector(pool).explain("SELECT 1", [])).rejects.toThrow("boom")
    expect(log).toEqual(["connect", "BEGIN READ ONLY", "EXPLAIN (VERBOSE, FORMAT JSON) SELECT 1 []", "ROLLBACK", "release"])
  })
  it("counts a bounded number of rows, quoting the table and schema", async () => {
    const { pool, log } = pgPool(() => [{ n: "1234" }])
    const inspector = createPgInspector(pool)
    expect(await inspector.countUpTo('we"ird', "app", 1000.9)).toBe(1234)
    expect(await inspector.countUpTo("t", undefined, 5)).toBe(1234)
    expect(log.filter((line) => line.startsWith("SELECT"))).toEqual(['SELECT count(*) AS n FROM (SELECT 1 FROM "app"."we""ird" LIMIT 1000) AS s', 'SELECT count(*) AS n FROM (SELECT 1 FROM "t" LIMIT 5) AS s'])
  })
  it("lists index names in lower case and reads the settings it judges", async () => {
    const { pool } = pgPool((text) => text.includes("pg_indexes") ? [{ indexname: "Jobs_Idx" }, { indexname: "b" }] : [{ name: "statement_timeout", setting: "0", unit: "ms" }, { name: "lock_timeout", setting: "5" }])
    const inspector = createPgInspector(pool)
    expect([...await inspector.objectNames()]).toEqual(["jobs_idx", "b"])
    expect(await inspector.settings()).toEqual({ statement_timeout: "0", lock_timeout: "5" })
    expect(inspector.dialect).toBe("postgres")
  })
  it("treats an unreadable count as zero rows", async () => { expect(await createPgInspector(pgPool(() => [{ n: "x" }]).pool).countUpTo("t", undefined, 5)).toBe(0) })
})

function mysqlPool(answer: (text: string) => unknown) {
  const log: string[] = []
  const pool = { getConnection: async () => { log.push("connect"); return { query: async (text: string, values?: unknown[]) => { log.push(values === undefined ? text : `${text} ${JSON.stringify(values)}`); return [answer(text), []] }, release: () => { log.push("release") } } } }
  return { pool, log }
}
describe("MySQL inspector", () => {
  it("plans in a read-only transaction that is always rolled back", async () => {
    const { pool, log } = mysqlPool(() => [{ table: "t", type: "ALL", key: null, rows: 9 }])
    const result = await createMySqlInspector(pool).explain("SELECT * FROM t WHERE a = ?", ["x"])
    expect(result.accesses[0]).toMatchObject({ table: "t", kind: "full-scan" })
    expect(log).toEqual(["connect", "START TRANSACTION READ ONLY", 'EXPLAIN SELECT * FROM t WHERE a = ? ["x"]', "ROLLBACK", "release"])
  })
  it("counts with a bound and quoted names, lists indexes in lower case, and reads the settings", async () => {
    const counted = mysqlPool(() => [{ n: 7 }])
    expect(await createMySqlInspector(counted.pool).countUpTo("we`ird", "db", 100)).toBe(7)
    expect(counted.log).toContain("SELECT COUNT(*) AS n FROM (SELECT 1 FROM `db`.`we``ird` LIMIT 100) AS s")
    expect(counted.log).toContain("ROLLBACK")
    expect([...await createMySqlInspector(mysqlPool(() => [{ n: "Idx_A" }, { INDEX_NAME: "Idx_B" }, { index_name: "Idx_C" }]).pool).objectNames()]).toEqual(["idx_a", "idx_b", "idx_c"])
    expect(await createMySqlInspector(mysqlPool(() => [{ sql_mode: "STRICT", transaction_isolation: "REPEATABLE-READ", innodb_lock_wait_timeout: 50 }]).pool).settings()).toEqual({ sql_mode: "STRICT", transaction_isolation: "REPEATABLE-READ", innodb_lock_wait_timeout: "50" })
    expect(await createMySqlInspector(mysqlPool(() => []).pool).settings()).toEqual({})
    expect(createMySqlInspector(counted.pool).dialect).toBe("mysql")
  })
  it("releases the connection when the plan fails", async () => {
    const log: string[] = []
    const pool = { getConnection: async () => ({ query: async (text: string) => { log.push(text); if (text.startsWith("EXPLAIN")) throw new Error("boom"); return [[], []] }, release: () => { log.push("release") } }) }
    await expect(createMySqlInspector(pool).explain("SELECT 1", [])).rejects.toThrow("boom")
    expect(log).toEqual(["START TRANSACTION READ ONLY", "EXPLAIN SELECT 1", "ROLLBACK", "release"])
  })
})

describe("D1 inspector", () => {
  function db(answer: (sql: string) => unknown[]) {
    const log: string[] = []
    return { log, database: { prepare: (sql: string) => { log.push(sql); const all = async () => ({ results: answer(sql) as never }); return { all, bind: (...values: unknown[]) => { log.push(`bind ${JSON.stringify(values)}`); return { all } } } } } }
  }
  it("asks for the query plan with the parameters, and reads the plan details", async () => {
    const { database, log } = db(() => [{ detail: "SCAN t" }])
    expect((await createD1Inspector(database).explain("SELECT * FROM t WHERE a = ?", [1])).accesses[0]).toMatchObject({ table: "t", kind: "full-scan" })
    expect(log).toEqual(["EXPLAIN QUERY PLAN SELECT * FROM t WHERE a = ?", "bind [1]"])
    const none = db(() => [{ detail: "SCAN t" }])
    await createD1Inspector(none.database).explain("SELECT 1", [])
    expect(none.log).toEqual(["EXPLAIN QUERY PLAN SELECT 1"])
  })
  it("counts with a bound, lists indexes and tables in lower case, and has no settings", async () => {
    const counted = db(() => [{ n: 3 }])
    expect(await createD1Inspector(counted.database).countUpTo('we"ird', undefined, 10.2)).toBe(3)
    expect(counted.log).toEqual(['SELECT COUNT(*) AS n FROM (SELECT 1 FROM "we""ird" LIMIT 10)'])
    const names = db(() => [{ name: "Jobs_Idx" }])
    expect([...await createD1Inspector(names.database).objectNames()]).toEqual(["jobs_idx"])
    expect(names.log).toEqual(["SELECT name FROM sqlite_master WHERE type IN ('index', 'table')"])
    expect(await createD1Inspector(names.database).settings()).toEqual({})
    expect(createD1Inspector(names.database).dialect).toBe("sqlite")
    expect(await createD1Inspector({ prepare: () => ({ all: async () => ({}), bind: () => ({ all: async () => ({}) }) }) }).objectNames()).toEqual(new Set())
  })
})

describe("plan readers, exactly", () => {
  it("PostgreSQL: accepts the bare plan cell, skips nodes without a relation, parses numeric strings, labels access kinds", () => {
    const plan = readPgPlan({ "QUERY PLAN": { Plan: { "Node Type": "Nested Loop", Plans: [{ "Node Type": "Index Scan", "Relation Name": "a", "Index Name": "a_i", "Plan Rows": "12" }, { "Node Type": "Seq Scan", "Relation Name": "b", "Plan Rows": "x" }, { "Node Type": "Hash" }] } } })
    expect(plan.accesses).toEqual([{ table: "a", kind: "index-lookup", index: "a_i", estimatedRows: 12, label: "Index Scan on a" }, { table: "b", kind: "full-scan", index: null, label: "Seq Scan on b" }])
    expect(plan.text).toBe("Nested Loop   rows=undefined\nIndex Scan a a_i rows=12\nSeq Scan b  rows=x\nHash   rows=undefined")
    expect(() => readPgPlan(undefined)).toThrow(TypeError)
    expect(() => readPgPlan([])).toThrow("not a PostgreSQL JSON plan")
    expect(() => readPgPlan([{ "QUERY PLAN": [{ Plan: "x" }] }])).toThrow(TypeError)
  })
  it("MySQL: labels, estimates and text", () => {
    const plan = readMySqlPlan([{ table: "a", type: "ALL", key: null, rows: 5 }, { table: "b", type: "index", key: "k", rows: null }, { table: "c", type: "eq_ref", key: "pk", rows: 1 }])
    expect(plan.accesses).toEqual([
      { table: "a", kind: "full-scan", index: null, estimatedRows: 5, label: "ALL scan of a" }, { table: "b", kind: "index-walk", index: "k", label: "index scan of b" }, { table: "c", kind: "index-lookup", index: "pk", estimatedRows: 1, label: "eq_ref access of c" },
    ])
    expect(plan.text).toBe("a type=ALL key=null rows=5\nb type=index key=k rows=null\nc type=eq_ref key=pk rows=1")
  })
  it("SQLite: every access phrase", () => {
    const plan = readSqlitePlan(["SCAN TABLE old_style", "SCAN t USING INTEGER PRIMARY KEY", "SEARCH u USING INTEGER PRIMARY KEY (rowid=?)", "SEARCH v USING AUTOMATIC COVERING INDEX (a=?)", "SCAN w USING COVERING INDEX w_i", "CO-ROUTINE x", "SCAN CONSTANT ROW"])
    expect(plan.accesses.map((a) => [a.table, a.kind, a.index])).toEqual([["old_style", "full-scan", null], ["t", "index-walk", null], ["u", "index-lookup", null], ["v", "index-lookup", null], ["w", "index-walk", "w_i"], ["CONSTANT", "full-scan", null]])
    expect(plan.accesses[0]!.label).toBe("SCAN TABLE old_style")
    expect(plan.text).toContain("CO-ROUTINE x")
  })
})

describe("runExplain, exactly", () => {
  const scanOf = (table: string) => ({ table, kind: "full-scan" as const, index: null, label: `Seq Scan on ${table}` })
  const fake = (rows: number, accesses = [scanOf("orders")]) => ({ dialect: "mysql" as const, explain: async () => ({ text: "T", accesses }), countUpTo: async (_t: string, _s: string | undefined, cap: number) => Math.min(rows, cap), objectNames: async () => new Set<string>(), settings: async () => ({}) })
  it("uses the default threshold, reports it, and spells its findings", async () => {
    expect(DEFAULT_EXPLAIN_MIN_ROWS).toBe(1000)
    const sql = "SELECT * FROM orders WHERE status = ?"
    const report = await runExplain({ inspector: fake(5000), queries: [{ name: "q", sql }] })
    expect(report).toMatchObject({ dialect: "mysql", minRows: 1000, fullScans: 1, notMeaningful: 0, refused: 0, errors: 0 })
    expect(report.queries[0]).toEqual({ name: "q", shape: sql, status: "full-scan", plan: "T", findings: [{ table: "orders", access: "full-scan", meaningful: true, detail: "reads every row of orders, which has at least 1000 rows", suggestion: { columns: ["status"], filterColumns: ["status"], orderColumns: [], statement: "CREATE INDEX `orders_status_idx` ON `orders` (`status`);", notes: [] } }] })
    const small = await runExplain({ inspector: fake(999), queries: [{ name: "q", sql }] })
    expect(small.queries[0]!.findings[0]!.detail).toBe("orders has fewer than 1000 rows, and a planner scans a small table on purpose: this result is not meaningful. Run it against data of production size (or analyze a copy) before acting on it")
    expect((await runExplain({ inspector: fake(1000), queries: [{ name: "q", sql }] })).fullScans).toBe(1)
  })
  it("names an index walk, a missing finding fix, an unnamed and a long name, and a duplicate", async () => {
    const walk = await runExplain({ inspector: fake(5000, [{ table: "orders", kind: "index-walk", index: "k", label: "x" }] as never), queries: [{ name: "w", sql: "SELECT * FROM orders" }] })
    expect(walk.queries[0]!.findings[0]).toMatchObject({ access: "index-walk", detail: "walks the whole index of orders, which has at least 1000 rows" })
    expect(walk.queries[0]!.findings[0]!.suggestion).toBeUndefined()
    const names = await runExplain({ inspector: fake(0, []), queries: [{ name: "", sql: "SELECT 1" }, { name: "n".repeat(300), sql: "SELECT 1" }, { name: undefined as never, sql: "SELECT 1" }] })
    expect(names.queries.map((q) => q.name)).toEqual(["(unnamed)", "n".repeat(120), "(unnamed)"])
    expect(names.queries[2]).toMatchObject({ status: "refused", message: 'Two declared queries are named "(unnamed)". Fix: give each query its own name.' })
  })
  it("a failure names only a safe code, and an unreadable code is left out", async () => {
    const failing = (error: unknown) => ({ ...fake(0), explain: async () => { throw error } })
    const code = await runExplain({ inspector: failing(Object.assign(new Error("x"), { code: "ER_NO_SUCH_TABLE" })), queries: [{ name: "a", sql: "SELECT 1" }] })
    expect(code.queries[0]).toEqual({ name: "a", shape: "SELECT ?", status: "error", findings: [], message: "The database could not plan this statement (ER_NO_SUCH_TABLE). Fix: check the statement and its parameters against the schema; the driver's message is not shown because it can quote a value." })
    for (const error of [new Error("x"), Object.assign(new Error("x"), { code: 42 }), Object.assign(new Error("x"), { code: "a b" }), Object.assign(new Error("x"), { code: "A".repeat(41) }), null]) {
      expect((await runExplain({ inspector: failing(error), queries: [{ name: "a", sql: "SELECT 1" }] })).queries[0]!.message).toContain("plan this statement. Fix:")
    }
    expect((await runExplain({ inspector: failing(Object.assign(new Error("x"), { code: "A".repeat(40) })), queries: [{ name: "a", sql: "SELECT 1" }] })).queries[0]!.message).toContain(`(${"A".repeat(40)})`)
  })
  it("rethrows an interrupt that happens while planning, and refuses nothing it should plan", async () => {
    const controller = new AbortController()
    const interrupting = { ...fake(0), explain: async () => { controller.abort(); throw new Error("aborted") } }
    await expect(runExplain({ inspector: interrupting, queries: [{ name: "a", sql: "SELECT 1" }], signal: controller.signal })).rejects.toThrow("aborted")
    const stops = new AbortController()
    await expect(runExplain({ inspector: { ...fake(0), explain: async () => { stops.abort(); return { text: "", accesses: [] } } }, queries: [{ name: "a", sql: "SELECT 1" }, { name: "b", sql: "SELECT 1" }], signal: stops.signal })).rejects.toMatchObject({ name: "AbortError", message: "explain was interrupted" })
  })
  it("rethrows what is not a refusal from the gate", async () => {
    await expect(runExplain({ inspector: fake(0), queries: [{ name: "a", sql: undefined as never }] })).resolves.toMatchObject({ refused: 1 })
  })
})
