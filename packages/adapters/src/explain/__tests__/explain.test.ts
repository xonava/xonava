import { describe, expect, it, vi } from "vitest"
import { assertReadOnlyQuery, fullScansOf, readMySqlPlan, readPgPlan, readSqlitePlan, runExplain, shapeOf, suggestIndex, UnsafeQueryError, type DatabaseInspector, type ReadPlan } from ".."

const pgPlan = (nodes: Record<string, unknown>) => [{ "QUERY PLAN": [{ Plan: nodes }] }]

describe("plan readers", () => {
  it("reads PostgreSQL sequential scans and index scans, children included, and not the heap node of a bitmap", () => {
    const plan = readPgPlan(pgPlan({ "Node Type": "Hash Join", Plans: [{ "Node Type": "Seq Scan", "Relation Name": "orders", Schema: "app", "Plan Rows": 900 }, { "Node Type": "Bitmap Heap Scan", "Relation Name": "users", Plans: [{ "Node Type": "Bitmap Index Scan", "Index Name": "users_idx" }] }, { "Node Type": "Index Only Scan", "Relation Name": "items", "Index Name": "items_pk" }] }))
    expect(plan.accesses).toEqual([
      { table: "orders", schema: "app", kind: "full-scan", index: null, estimatedRows: 900, label: "Seq Scan on orders" },
      { table: "items", kind: "index-lookup", index: "items_pk", label: "Index Only Scan on items" },
    ])
    expect(plan.text).toContain("Seq Scan orders  rows=900")
  })
  it("rejects something that is not a PostgreSQL plan", () => { expect(() => readPgPlan([{ other: 1 }])).toThrow("not a PostgreSQL JSON plan") })
  it("reads MySQL: ALL is a scan, index a walk, the rest lookups, derived tables nothing", () => {
    const plan = readMySqlPlan([{ table: "a", type: "ALL", key: null, rows: 5 }, { table: "b", type: "index", key: "b_idx", rows: 9 }, { table: "c", type: "ref", key: "c_idx", rows: 1 }, { table: null, type: null, key: null, rows: null }])
    expect(plan.accesses.map((a) => [a.table, a.kind])).toEqual([["a", "full-scan"], ["b", "index-walk"], ["c", "index-lookup"]])
  })
  it("reads SQLite: SCAN without an index is a scan, with one a walk, SEARCH a lookup", () => {
    const plan = readSqlitePlan(["SCAN items", "SCAN docs USING COVERING INDEX docs_idx", "SEARCH jobs USING INDEX jobs_idx (status=?)", "USE TEMP B-TREE FOR ORDER BY"])
    expect(plan.accesses.map((a) => [a.table, a.kind, a.index])).toEqual([["items", "full-scan", null], ["docs", "index-walk", "docs_idx"], ["jobs", "index-lookup", "jobs_idx"]])
  })
  it("counts an index walk as a full read only without a LIMIT or the scenario's allowance", () => {
    const accesses = readMySqlPlan([{ table: "a", type: "index", key: "k", rows: 1 }, { table: "z", type: "ALL", key: null, rows: 1 }]).accesses
    expect(fullScansOf(accesses, { bounded: false }).map((a) => a.table)).toEqual(["a", "z"])
    expect(fullScansOf(accesses, { bounded: true }).map((a) => a.table)).toEqual(["z"])
    expect(fullScansOf(accesses, { bounded: false, allowIndexWalk: true }).map((a) => a.table)).toEqual(["z"])
    expect(fullScansOf(accesses, { bounded: false, tables: new Set(["a"]) }).map((a) => a.table)).toEqual(["a"])
  })
})

describe("the read-only gate", () => {
  const refused = ["INSERT INTO t VALUES (1)", "UPDATE t SET a = 1", "DELETE FROM t", "SELECT 1; DROP TABLE t", "WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x", "SELECT * INTO copy FROM t", "SELECT * FROM t FOR UPDATE", "SELECT * FROM t FOR SHARE", "SELECT * FROM t FOR NO KEY UPDATE", "EXPLAIN ANALYZE SELECT 1", "ANALYZE t", "SELECT 1 -- hidden", "SELECT 1 /* x */", "SELECT $$x$$", "", "   ", "CREATE INDEX i ON t (a)", "SELECT * FROM t INTO OUTFILE '/tmp/x'", "PRAGMA writable_schema = 1", "SELECT 'unterminated", "TRUNCATE t", "CALL p()", "SET ROLE x", "COPY t TO '/tmp/x'", "select * from t lock in share mode", "VACUUM"]
  it.each(refused)("refuses %j", (sql) => { expect(() => assertReadOnlyQuery(sql)).toThrow(UnsafeQueryError) })
  it("accepts plain reads, a trailing semicolon, and write words inside strings and quoted names", () => {
    for (const sql of ["SELECT * FROM t WHERE a = $1;", "select a from t where b = 'delete from x; drop table y'", "WITH c AS (SELECT 1) SELECT * FROM c", `SELECT "update", "insert" FROM "delete"`, "SELECT * FROM t WHERE a = ? ORDER BY b LIMIT 10"]) expect(() => assertReadOnlyQuery(sql), sql).not.toThrow()
  })
  it("never puts the statement in the refusal", () => {
    try { assertReadOnlyQuery("DELETE FROM secrets WHERE token = 'abc123'") } catch (error) { expect((error as Error).message).not.toContain("abc123"); expect((error as Error).message).not.toContain("secrets") }
  })
  it("shows a statement with every literal replaced", () => {
    expect(shapeOf("SELECT * FROM users WHERE email = 'a@b.c' AND age > 30 AND id = $1")).toBe('SELECT * FROM users WHERE email = ? AND age > ? AND id = $1')
  })
})

describe("index suggestions", () => {
  it("puts equality columns first, then a range, and no order column after a range", () => {
    expect(suggestIndex("postgres", "SELECT * FROM orders WHERE status = $1 AND tenant_id = $2 AND created_at > $3 ORDER BY id", "orders")).toMatchObject({ columns: ["status", "tenant_id", "created_at"], statement: 'CREATE INDEX "orders_status_tenant_id_created_at_idx" ON "orders" ("status", "tenant_id", "created_at");' })
  })
  it("appends the order columns when there is no range, keeping the direction", () => {
    expect(suggestIndex("mysql", "SELECT * FROM jobs WHERE status = ? ORDER BY priority DESC, id LIMIT 5", "jobs")?.statement).toBe("CREATE INDEX `jobs_status_priority_id_idx` ON `jobs` (`status`, `priority` DESC, `id`);")
  })
  it("indexes an order-only query, resolves aliases and joins, and keeps the schema", () => {
    expect(suggestIndex("sqlite", "SELECT * FROM events ORDER BY at DESC LIMIT 10", "events")?.columns).toEqual(["at DESC"])
    expect(suggestIndex("postgres", "SELECT * FROM a x JOIN b y ON y.a_id = x.id WHERE y.flag = true AND x.kind = 'k'", "b", "app")).toMatchObject({ columns: ["flag"], statement: 'CREATE INDEX "b_flag_idx" ON "app"."b" ("flag");' })
  })
  it("handles BETWEEN, IN, IS NULL and subqueries", () => {
    expect(suggestIndex("postgres", "SELECT * FROM t WHERE a BETWEEN 1 AND 5 AND b IN (1, 2) AND c IS NULL", "t")?.columns).toEqual(["b", "c", "a"])
    expect(suggestIndex("postgres", "SELECT * FROM x WHERE id IN (SELECT t_id FROM t WHERE flag = $1)", "t")?.columns).toEqual(["flag"])
  })
  it("says what a prefix and a leading wildcard need, and refuses to guess for OR", () => {
    expect(suggestIndex("postgres", "SELECT * FROM t WHERE name LIKE 'ab%'", "t")?.notes[0]).toContain("text_pattern_ops")
    expect(suggestIndex("postgres", "SELECT * FROM t WHERE name LIKE '%ab' AND a = 1", "t")).toMatchObject({ columns: ["a"], notes: [expect.stringContaining("full-text")] })
    expect(suggestIndex("postgres", "SELECT * FROM t WHERE a = 1 OR b = 2", "t")).toBeUndefined()
  })
  it("has nothing to suggest for a query that filters and orders nothing", () => { expect(suggestIndex("postgres", "SELECT * FROM t", "t")).toBeUndefined() })
  it("shortens a name over 63 characters deterministically", () => {
    const sql = `SELECT * FROM t WHERE ${["a_very_long_column_name_one", "a_very_long_column_name_two", "a_very_long_column_name_three"].map((c) => `${c} = 1`).join(" AND ")}`
    const first = suggestIndex("postgres", sql, "t")!.statement
    expect(first).toBe(suggestIndex("postgres", sql, "t")!.statement)
    expect(/"([^"]+)" ON/.exec(first)![1]!.length).toBeLessThanOrEqual(63)
  })
})

const plan = (text: string, accesses: ReadPlan["accesses"]): ReadPlan => ({ text, accesses })
function inspector(options: { plans?: Record<string, ReadPlan>; rows?: Record<string, number>; fail?: unknown } = {}): DatabaseInspector & { explain: ReturnType<typeof vi.fn>; countUpTo: ReturnType<typeof vi.fn> } {
  return {
    dialect: "postgres",
    explain: vi.fn(async (sql: string) => { if (options.fail !== undefined) throw options.fail; return options.plans?.[sql] ?? plan("Index Scan", []) }),
    countUpTo: vi.fn(async (table: string, _schema: string | undefined, cap: number) => Math.min(options.rows?.[table] ?? 0, cap)),
    objectNames: async () => new Set(), settings: async () => ({}),
  }
}
const scan = (table: string) => ({ table, kind: "full-scan" as const, index: null, label: `Seq Scan on ${table}` })

describe("runExplain", () => {
  it("flags a full scan of a large table with the index that fixes it, and says a small table is not meaningful", async () => {
    const big = "SELECT * FROM orders WHERE status = $1", small = "SELECT * FROM colors WHERE name = $1"
    const report = await runExplain({ inspector: inspector({ plans: { [big]: plan("Seq Scan orders", [scan("orders")]), [small]: plan("Seq Scan colors", [scan("colors")]) }, rows: { orders: 50_000, colors: 12 } }), queries: [{ name: "big", sql: big, params: ["open"] }, { name: "small", sql: small, params: ["red"] }] })
    expect(report).toMatchObject({ fullScans: 1, notMeaningful: 1, refused: 0, errors: 0 })
    expect(report.queries[0]).toMatchObject({ status: "full-scan", findings: [{ table: "orders", meaningful: true, suggestion: { columns: ["status"], statement: 'CREATE INDEX "orders_status_idx" ON "orders" ("status");' } }] })
    expect(report.queries[1]).toMatchObject({ status: "not-meaningful", findings: [{ table: "colors", meaningful: false }] })
    expect(report.queries[1]!.findings[0]!.detail).toContain("not meaningful")
    expect(report.queries[1]!.findings[0]!.suggestion).toBeUndefined()
  })
  it("passes a statement that uses its index, and does not flag a bounded index walk", async () => {
    const sql = "SELECT * FROM t ORDER BY id LIMIT 5"
    const report = await runExplain({ inspector: inspector({ plans: { [sql]: plan("walk", [{ table: "t", kind: "index-walk", index: "t_pk", label: "x" }]) }, rows: { t: 9999 } }), queries: [{ name: "q", sql }] })
    expect(report.queries[0]!.status).toBe("ok")
  })
  it("never sends a refused statement to the database", async () => {
    const db = inspector()
    const report = await runExplain({ inspector: db, queries: [{ name: "w", sql: "DELETE FROM orders" }, { name: "x", sql: "SELECT 1; SELECT 2" }] })
    expect(db.explain).not.toHaveBeenCalled()
    expect(db.countUpTo).not.toHaveBeenCalled()
    expect(report).toMatchObject({ refused: 2 })
    expect(report.queries[0]!.message).toContain("never runs a write")
  })
  it("never prints a parameter value, a literal or a driver message, in any report field", async () => {
    const secret = "tok-4711-zzz"
    const sql = `SELECT * FROM users WHERE email = '${secret}-lit' AND token = $1`
    const ok = await runExplain({ inspector: inspector({ plans: { [sql]: plan("Seq Scan users", [scan("users")]) }, rows: { users: 5000 } }), queries: [{ name: "q", sql, params: [secret] }] })
    const failing = await runExplain({ inspector: inspector({ fail: Object.assign(new Error(`invalid input syntax for "${secret}"`), { code: "22P02" }) }), queries: [{ name: "q", sql, params: [secret] }] })
    const odd = await runExplain({ inspector: inspector({ fail: Object.assign(new Error(secret), { code: `bad code ${secret}` }) }), queries: [{ name: "q", sql, params: [secret] }] })
    for (const report of [ok, failing, odd]) expect(JSON.stringify(report)).not.toContain(secret)
    expect(failing.queries[0]).toMatchObject({ status: "error" }); expect(failing.queries[0]!.message).toContain("22P02")
    expect(odd.queries[0]!.message).not.toContain("bad code")
  })
  it("passes the parameters to the planner only", async () => {
    const db = inspector()
    await runExplain({ inspector: db, queries: [{ name: "q", sql: "SELECT * FROM t WHERE a = $1", params: [7] }] })
    expect(db.explain).toHaveBeenCalledWith("SELECT * FROM t WHERE a = $1", [7])
  })
  it("refuses a duplicate name and honours the threshold and an interrupt", async () => {
    const sql = "SELECT * FROM t WHERE a = $1"
    const db = inspector({ plans: { [sql]: plan("s", [scan("t")]) }, rows: { t: 50 } })
    expect((await runExplain({ inspector: db, queries: [{ name: "a", sql }, { name: "a", sql }], minRows: 10 })).queries.map((q) => q.status)).toEqual(["full-scan", "refused"])
    const controller = new AbortController(); controller.abort()
    await expect(runExplain({ inspector: db, queries: [{ name: "a", sql }], signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" })
  })
})

describe("SQLite plan lines", () => {
  it("reads the table with and without the TABLE keyword, and a name at the end of the line", () => {
    expect(readSqlitePlan(["SCAN TABLE items", "SCAN items", "SEARCH TABLE jobs USING INDEX jobs_idx (status=?)"]).accesses.map((access) => [access.table, access.kind, access.index])).toEqual([
      ["items", "full-scan", null], ["items", "full-scan", null], ["jobs", "index-lookup", "jobs_idx"],
    ])
  })

  it("gives up on a long malformed line in linear time", () => {
    const line = `SCAN ${"!".repeat(200_000)}\n\nx`
    const started = performance.now()
    expect(readSqlitePlan([line]).accesses).toEqual([])
    // The quadratic pattern took over a second for a line a fifth of this length.
    expect(performance.now() - started).toBeLessThan(1_000)
  })
})
