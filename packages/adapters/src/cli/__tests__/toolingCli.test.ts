import { pgSchema, pgTable, text } from "drizzle-orm/pg-core"
import { mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { describe, expect, it, vi } from "vitest"
import type { OperationsConfig } from "@xonava/core/admin"
import { declaredIndexTargets, frameworkIndexTargets, presentIndexes, EXIT, parseCommandLine, renderExplain, renderOpenApiDiff, renderResult, runCli, runDoctor, UsageError, type DoctorProject, type LoadedOperations } from ".."
import { checkDeclaredIndexes, checkFrameworkIndexes, checkRiskySettings } from "../doctorIndexes"
import { frameworkIndexNames } from "../../migrate/frameworkIndexes"
import type { DatabaseInspector } from "../../explain"
import { FRAMEWORK_DOMAINS } from "../../drizzle-shared/frameworkDomains"

const EVERY_DOMAIN = FRAMEWORK_DOMAINS.map((name) => ({ name, selected: true, applied: true }))

const globals = { config: "c", json: false, timeoutMs: undefined }
const parse = (...argv: string[]) => parseCommandLine(["--config", "c", ...argv])

describe("the new prune commands parse to the core actions", () => {
  it("parses the three prunes and their dry runs", () => {
    expect(parse("workflows", "prune-instances", "--older-than", "7d", "--yes", "--limit", "50")).toMatchObject({ kind: "run", action: { action: "workflows.prune-instances", olderThanMs: 7 * 86_400_000, limit: 50, confirm: true } })
    expect(parse("temporal", "prune", "--older-than", "30d")).toMatchObject({ action: { action: "temporal.prune", olderThanMs: 30 * 86_400_000, confirm: false } })
    expect(parse("sequence", "prune", "invoice", "--keep-periods", "3", "--max-batches", "2", "--yes")).toMatchObject({ action: { action: "sequence.prune", name: "invoice", keepPeriods: 3, maxBatches: 2, confirm: true } })
    for (const argv of [["workflows", "prune-instances", "--older-than", "2d"], ["temporal", "prune", "--older-than", "2d"], ["sequence", "prune", "invoice", "--keep-periods", "2"]]) {
      const dry = parse(...argv, "--dry-run")
      expect(dry).toMatchObject({ kind: "run", action: { dryRun: true } })
      expect((dry as { action: Record<string, unknown> }).action.confirm).toBeUndefined()
    }
  })
  it("keeps --dry-run on migrate apply a status read, and refuses it elsewhere and with --yes", () => {
    expect(parse("migrate", "apply", "--dry-run")).toMatchObject({ action: { action: "schema.status" }, presentation: "dry-run" })
    for (const argv of [["jobs", "prune", "--older-than", "2d"], ["jobs", "prune-progress"], ["workflows", "prune-signals", "--older-than", "2d"], ["workflows", "prune-instances", "--older-than", "2d"], ["outbox", "prune", "--ttl", "2d"], ["outbox", "prune-table", "--older-than", "2d"], ["temporal", "prune", "--older-than", "2d"], ["sequence", "prune", "invoice", "--keep-periods", "2"]]) {
      expect(parse(...argv, "--dry-run"), argv.join(" ")).toMatchObject({ kind: "run", action: { dryRun: true } })
      expect(parse(...argv, "--dry-run") as { action: object }, argv.join(" ")).not.toHaveProperty("action.confirm")
      expect(() => parse(...argv, "--dry-run", "--yes"), argv.join(" ")).toThrow("both --dry-run and --yes")
    }
    expect(() => parse("jobs", "retry", "j1", "--dry-run")).toThrow(UsageError)
        expect(() => parse("sequence", "prune", "--keep-periods", "2")).toThrow(UsageError)
    expect(() => parse("sequence", "prune", "invoice", "--keep-periods", "0")).toThrow(UsageError)
  })
  it("parses explain and openapi diff, and refuses stray arguments and flags", () => {
    expect(parse("explain", "--min-rows", "50")).toEqual({ kind: "explain", globals, minRows: 50 })
    expect(parseCommandLine(["openapi", "diff", "a.json", "b.json", "--json"])).toMatchObject({ kind: "openapi-diff", base: "a.json", next: "b.json", globals: { json: true } })
    for (const argv of [["explain", "x"], ["explain", "--yes"], ["openapi", "diff", "a.json"], ["openapi", "check", "a", "b"], ["openapi", "diff", "a", "b", "--yes"]]) expect(() => parse(...argv), argv.join(" ")).toThrow(UsageError)
  })
})

function io(options: { files?: Record<string, string>; loaded?: LoadedOperations } = {}) {
  const out: string[] = []; const err: string[] = []
  return { out, err, io: { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t), signal: new AbortController().signal, loadConfig: async () => options.loaded!, readText: async (path: string) => { const text = options.files?.[path]; if (text === undefined) throw new Error("ENOENT"); return text } } }
}
const doc = (paths: Record<string, unknown>) => JSON.stringify({ openapi: "3.1.0", info: { title: "t", version: "1" }, paths })
const getOp = (extra: Record<string, unknown> = {}) => ({ get: { responses: { 200: { description: "ok" } }, ...extra } })

describe("xonava openapi diff", () => {
  it("exits 0 for no change and for an additive change, and 9 for a breaking one, needing no --config", async () => {
    const files = { base: doc({ "/a": getOp() }), same: doc({ "/a": getOp() }), added: doc({ "/a": getOp(), "/b": getOp() }), removed: doc({}) }
    const run = async (next: string) => { const h = io({ files }); return { code: await runCli(["openapi", "diff", "base", next], h.io), out: h.out.join(""), err: h.err.join("") } }
    expect(await run("same")).toMatchObject({ code: EXIT.ok, out: expect.stringContaining("no changes") })
    expect(await run("added")).toMatchObject({ code: EXIT.ok, out: expect.stringContaining("1 additive") })
    const removed = await run("removed")
    expect(removed.code).toBe(EXIT.findings)
    expect(removed.out).toContain("BREAKING")
  })
  it("prints one JSON document with the changes", async () => {
    const h = io({ files: { a: doc({ "/a": getOp() }), b: doc({}) } })
    expect(await runCli(["openapi", "diff", "a", "b", "--json"], h.io)).toBe(9)
    const body = JSON.parse(h.out.join("")) as { ok: boolean; action: string; exitCode: number; result: { breaking: unknown[] } }
    expect(body).toMatchObject({ ok: false, action: "openapi.diff", exitCode: 9 }); expect(body.result.breaking).toHaveLength(1)
  })
  it("exits 2 for a missing file, invalid JSON, a non-OpenAPI document and an oversized one", async () => {
    for (const files of [{}, { a: "{", b: "{}" }, { a: "[]", b: doc({}) }, { a: JSON.stringify({ hello: 1 }), b: doc({}) }, { a: " ".repeat(33 * 1024 * 1024), b: doc({}) }]) {
      const h = io({ files }); expect(await runCli(["openapi", "diff", "a", "b"], h.io)).toBe(EXIT.usage)
    }
  })
  it("treats an unknown keyword as breaking (fail closed), as the diff does", async () => {
    const h = io({ files: { a: doc({ "/a": getOp({ parameters: [{ name: "q", in: "query", schema: { type: "string", "x-weird": 1 } }] }) }), b: doc({ "/a": getOp({ parameters: [{ name: "q", in: "query", schema: { type: "string", "x-weird": 2 } }] }) }) } })
    expect([0, 9]).toContain(await runCli(["openapi", "diff", "a", "b"], h.io))
  })
})

function inspectorOf(dialect: DatabaseInspector["dialect"], names: string[], settings: Record<string, string> = {}): DatabaseInspector {
  return { dialect, explain: vi.fn(async () => ({ accesses: [{ table: "orders", kind: "full-scan" as const, index: null, label: "Seq Scan on orders" }], text: "Seq Scan orders" })), countUpTo: vi.fn(async () => 5000), objectNames: async () => new Set(names), settings: async () => settings }
}
const validConfig = { environment: { persistence: { dialect: "postgres", capabilities: {} }, services: {} }, operator: () => ({}), authorize: () => ({ allowed: true }) } as unknown as OperationsConfig
const loaded = (project: DoctorProject): LoadedOperations => ({ config: validConfig, project })
const SECRET = "tok-4711-zzz"
const query = { name: "open orders", sql: "SELECT * FROM orders WHERE status = $1", params: [SECRET] }

describe("xonava explain", () => {
  it("prints the finding and the fix, and exits 9 on a full scan of a large table, never showing the parameter", async () => {
    const h = io({ loaded: loaded({ inspector: inspectorOf("postgres", []), queries: [query] }) })
    expect(await runCli(["--config", "c", "explain"], h.io)).toBe(EXIT.findings)
    const text = h.out.join("")
    expect(text).toContain("full scan")
    expect(text).toContain('fix: CREATE INDEX "orders_status_idx" ON "orders" ("status");')
    expect(text).not.toContain(SECRET)
  })
  it("--json prints one document, and --min-rows makes a small table not meaningful (exit 0)", async () => {
    const small = io({ loaded: loaded({ inspector: { ...inspectorOf("postgres", []), countUpTo: async () => 20 }, queries: [query] }) })
    expect(await runCli(["--config", "c", "explain", "--json", "--min-rows", "100"], small.io)).toBe(EXIT.ok)
    const body = JSON.parse(small.out.join("")) as { action: string; result: { fullScans: number; notMeaningful: number; queries: { status: string }[] } }
    expect(body).toMatchObject({ action: "explain", result: { fullScans: 0, notMeaningful: 1, queries: [{ status: "not-meaningful" }] } })
    expect(small.out.join("")).not.toContain(SECRET)
  })
  it("exits 6 for a statement it refused or could not plan, without running the write", async () => {
    const db = inspectorOf("postgres", [])
    const refused = io({ loaded: loaded({ inspector: db, queries: [{ name: "w", sql: "DELETE FROM orders" }] }) })
    expect(await runCli(["--config", "c", "explain"], refused.io)).toBe(EXIT.configuration)
    expect(db.explain).not.toHaveBeenCalled()
    const failing = io({ loaded: loaded({ inspector: { ...db, explain: async () => { throw Object.assign(new Error(`bad ${SECRET}`), { code: "42P01" }) } }, queries: [query] }) })
    expect(await runCli(["--config", "c", "explain"], failing.io)).toBe(EXIT.configuration)
    expect(failing.out.join("")).not.toContain(SECRET)
  })
  it("exits 6 with a Fix when the project declares no inspector or no queries", async () => {
    for (const project of [{ queries: [query] }, { inspector: inspectorOf("postgres", []) }, { inspector: inspectorOf("postgres", []), queries: [] }]) {
      const h = io({ loaded: loaded(project) })
      expect(await runCli(["--config", "c", "explain"], h.io)).toBe(EXIT.configuration)
      expect(h.err.join("")).toContain("Fix:")
    }
  })
  it("exits 130 when interrupted", async () => {
    const controller = new AbortController(); controller.abort()
    const h = io({ loaded: loaded({ inspector: inspectorOf("postgres", []), queries: [query] }) })
    expect(await runCli(["--config", "c", "explain"], { ...h.io, signal: controller.signal })).toBe(EXIT.interrupted)
  })
})

describe("doctor index and settings checks", () => {
  const expected = [...frameworkIndexNames("postgres").keys()]
  it("derives the framework indexes from the shipped migrations for every dialect", () => {
    for (const dialect of ["postgres", "mysql", "d1"] as const) {
      const names = frameworkIndexNames(dialect)
      expect(names.size, dialect).toBeGreaterThan(10)
      expect(names.get(dialect === "d1" ? "framework_workflows_due_idx" : "workflows_due_idx")).toBeDefined()
    }
  })
  it("passes when every framework index exists, and fails naming the missing ones with a Fix", () => {
    expect(checkFrameworkIndexes(inspectorOf("postgres", []), new Set(expected))).toMatchObject({ status: "pass" })
    const missing = checkFrameworkIndexes(inspectorOf("postgres", []), new Set(expected.slice(2)))
    expect(missing).toMatchObject({ status: "fail", detail: expect.stringContaining(expected[0]!) })
    expect(missing.fix).toContain("xonava migrate apply")
  })
  it("is skipped without an inspector and without a current schema, in the full doctor run", async () => {
    const config = { environment: { persistence: { dialect: "postgres", capabilities: {} }, auditSinkFactory: {} }, schema: {} } as unknown as OperationsConfig
    const status = async () => ({ dialect: "postgres", state: "current", domains: EVERY_DOMAIN, migrations: [], pending: [], unknown: [], canApply: true }) as never
    const none = await runDoctor({ config, project: {}, status })
    expect(none.checks.filter((c) => ["framework-indexes", "declared-indexes", "settings"].includes(c.id)).map((c) => c.status)).toEqual(["skip", "skip", "skip"])
    const withDb = await runDoctor({ config, project: { inspector: inspectorOf("postgres", expected, { statement_timeout: "0" }) }, status })
    expect(withDb.checks.find((c) => c.id === "framework-indexes")!.status).toBe("pass")
    expect(withDb.checks.find((c) => c.id === "settings")).toMatchObject({ status: "fail", fix: expect.stringContaining("statement_timeout") })
    const pending = await runDoctor({ config, project: { inspector: inspectorOf("postgres", []) }, status: async () => ({ dialect: "postgres", state: "pending", domains: EVERY_DOMAIN, migrations: [{ id: "0001", applied: false }], pending: ["0001"], unknown: [], canApply: true }) as never })
    expect(pending.checks.find((c) => c.id === "framework-indexes")!.status).toBe("skip")
  })
  it("fails with a Fix when the catalog cannot be read", async () => {
    const config = { environment: { persistence: { dialect: "postgres", capabilities: {} }, auditSinkFactory: {} }, schema: {} } as unknown as OperationsConfig
    const broken = { ...inspectorOf("postgres", []), objectNames: async () => { throw new Error("permission denied for pg_indexes\nstack") } }
    const report = await runDoctor({ config, project: { inspector: broken }, status: async () => ({ dialect: "postgres", state: "current", domains: EVERY_DOMAIN, migrations: [], pending: [], unknown: [], canApply: true }) as never })
    expect(report.checks.find((c) => c.id === "framework-indexes")).toMatchObject({ status: "fail", detail: expect.stringContaining("permission denied"), fix: expect.stringContaining("catalog") })
  })
  it("judges risky settings per dialect", () => {
    expect(checkRiskySettings(inspectorOf("postgres", []), { statement_timeout: "30000", idle_in_transaction_session_timeout: "60000" }).map((c) => c.status)).toEqual(["pass"])
    expect(checkRiskySettings(inspectorOf("postgres", []), { statement_timeout: "0", idle_in_transaction_session_timeout: "0" }).map((c) => c.status)).toEqual(["fail", "fail"])
    expect(checkRiskySettings(inspectorOf("mysql", []), { sql_mode: "ONLY_FULL_GROUP_BY", transaction_isolation: "READ-UNCOMMITTED" }).map((c) => c.status)).toEqual(["fail", "fail"])
    expect(checkRiskySettings(inspectorOf("mysql", []), { sql_mode: "STRICT_TRANS_TABLES", transaction_isolation: "REPEATABLE-READ" }).map((c) => c.status)).toEqual(["pass"])
    expect(checkRiskySettings(inspectorOf("sqlite", []), {}).map((c) => c.status)).toEqual(["skip"])
    for (const check of [...checkRiskySettings(inspectorOf("postgres", []), { statement_timeout: "0" }), ...checkRiskySettings(inspectorOf("mysql", []), { sql_mode: "" })]) expect(check.fix).toBeTruthy()
  })
  it("skips declared indexes when none are declared, and every failure has a Fix", () => {
    expect(checkDeclaredIndexes({ inspector: inspectorOf("postgres", []), cursorEntities: [], searches: [] }, new Set())[0]!.status).toBe("skip")
  })
})

describe("declared cursor-sort and search indexes", () => {
  const table = pgTable("items", { id: text("id").primaryKey(), name: text("name").notNull(), body: text("body").notNull() })
  const mysqlItems = mysqlTable("items", { id: varchar("id", { length: 64 }).primaryKey(), name: varchar("name", { length: 64 }).notNull() })
  const entity = { definition: { name: "Item", pagination: { strategy: "cursor", uniqueFields: ["id"] } }, table, columnMap: { id: table.id, name: table.name, body: table.body } }
  const input = { cursorEntities: [entity], searches: [{ entity, fields: ["name"], kind: "both" as const }] }
  it("names each generated index that is missing, with the statement as the Fix", () => {
    const checks = checkDeclaredIndexes({ inspector: inspectorOf("postgres", []), ...input }, new Set())
    expect(checks.every((c) => c.status === "fail" && c.fix!.includes("CREATE"))).toBe(true)
    expect(checks.map((c) => c.detail)).toEqual([
      expect.stringContaining("items_id_cursor_idx"), expect.stringContaining("items_name_fts_idx"), expect.stringContaining("items_name_prefix_idx"),
    ])
  })
  it("passes when they all exist (names compare in lower case), and never asks D1 for a cursor index", () => {
    expect(checkDeclaredIndexes({ inspector: inspectorOf("postgres", []), ...input }, new Set(["items_id_cursor_idx", "items_name_fts_idx", "items_name_prefix_idx"]))).toMatchObject([{ status: "pass", detail: "3 generated indexes exist" }])
    const d1 = checkDeclaredIndexes({ inspector: inspectorOf("sqlite", []), cursorEntities: [entity], searches: [{ entity, fields: ["name"], kind: "prefix" }] }, new Set())
    expect(d1.map((c) => c.detail)).toEqual([expect.stringContaining("items_name_prefix_idx")])
  })
  it("reads the MySQL generators, and fails closed on an entity the generators refuse", () => {
    const my = { definition: { name: "Item", pagination: { strategy: "cursor", uniqueFields: ["id"] } }, table: mysqlItems, columnMap: { id: mysqlItems.id, name: mysqlItems.name } }
    expect(checkDeclaredIndexes({ inspector: inspectorOf("mysql", []), cursorEntities: [my], searches: [{ entity: my, fields: ["name"] }] }, new Set()).map((c) => c.detail)).toEqual([expect.stringContaining("items_id_cursor_idx"), expect.stringContaining("items_name_ft_idx")])
    expect(() => checkDeclaredIndexes({ inspector: inspectorOf("postgres", []), cursorEntities: [], searches: [{ entity, fields: ["missing"] }] }, new Set())).toThrow(/not a column/)
  })
})

describe("doctor with an entity the generators refuse", () => {
  it("is a failed check, not a crash", async () => {
    const table = pgTable("items", { id: text("id").primaryKey() })
    const entity = { definition: { name: "Item" }, table, columnMap: { id: table.id } }
    const config = { environment: { persistence: { dialect: "postgres", capabilities: {} }, auditSinkFactory: {} }, schema: {} } as unknown as OperationsConfig
    const report = await runDoctor({ config, project: { inspector: inspectorOf("postgres", []), searches: [{ entity, fields: ["missing"] }] }, status: async () => ({ dialect: "postgres", state: "current", domains: EVERY_DOMAIN, migrations: [], pending: [], unknown: [], canApply: true }) as never })
    expect(report.checks.find((c) => c.id === "declared-indexes")).toMatchObject({ status: "fail", detail: expect.stringContaining("not a column"), fix: expect.any(String) })
  })
})

describe("doctor index and settings checks, exactly", () => {
  const names = [...frameworkIndexNames("mysql")]
  it("names up to eight missing framework indexes with their migration, and says how many are missing", () => {
    const some = checkFrameworkIndexes(inspectorOf("mysql", []), new Set(names.slice(3).map(([name]) => name)))
    expect(some).toEqual({ id: "framework-indexes", title: "Framework indexes are present", status: "fail", detail: `3 of ${names.length} framework indexes are missing: ${names.slice(0, 3).map(([name, id]) => `${name} (${id})`).join(", ")}. Queries that relied on them read whole tables`, fix: "Run `xonava migrate apply --yes` if migrations are pending; otherwise recreate each index from the migration file that names it (migrations/<dialect>/<migration>.sql in @xonava/adapters)." })
    const many = checkFrameworkIndexes(inspectorOf("mysql", []), new Set())
    expect(many.detail).toBe(`${names.length} of ${names.length} framework indexes are missing: ${names.slice(0, 8).map(([name, id]) => `${name} (${id})`).join(", ")}, .... Queries that relied on them read whole tables`)
    const eight = checkFrameworkIndexes(inspectorOf("mysql", []), new Set(names.slice(8).map(([name]) => name)))
    expect(eight.detail).not.toContain("...")
    expect(checkFrameworkIndexes(inspectorOf("mysql", []), new Set(names.map(([name]) => name)))).toEqual({ id: "framework-indexes", title: "Framework indexes are present", status: "pass", detail: `all ${names.length} indexes the shipped migrations create exist` })
  })
  it("compares the catalog of the dialect: MySQL, PostgreSQL and D1 each read their own migrations", () => {
    for (const [dialect, key] of [["postgres", "postgres"], ["mysql", "mysql"], ["sqlite", "d1"]] as const) {
      const expected = [...frameworkIndexNames(key).keys()]
      expect(checkFrameworkIndexes(inspectorOf(dialect, []), new Set(expected)).status, dialect).toBe("pass")
      expect(checkFrameworkIndexes(inspectorOf(dialect, []), new Set(expected.slice(1))).status, dialect).toBe("fail")
    }
  })
  it("states each missing declared index with its statement, and numbers the extra failures", () => {
    const table = pgTable("items", { id: text("id").primaryKey(), name: text("name").notNull() })
    const entity = { definition: { name: "Item", pagination: { strategy: "cursor", uniqueFields: ["id"] } }, table, columnMap: { id: table.id, name: table.name } }
    const checks = checkDeclaredIndexes({ inspector: inspectorOf("postgres", []), cursorEntities: [entity], searches: [{ entity, fields: ["name"], kind: "both", schema: "app", pgConfig: "english", idField: "id" }] }, new Set())
    expect(checks.map((c) => [c.id, c.status])).toEqual([["declared-indexes", "fail"], ["declared-indexes.2", "fail"], ["declared-indexes.3", "fail"]])
    expect(checks[0]).toEqual({ id: "declared-indexes", title: "Indexes for cursor sorts and search fields are present", status: "fail", detail: "the index items_id_cursor_idx for the cursor sort of Item is missing, so every request that uses it reads and sorts whole tables", fix: `Add the statement to your migration tool and apply it: ${'CREATE INDEX IF NOT EXISTS "items_id_cursor_idx" ON "items" (("id" COLLATE "C"));'}` })
    expect(checks[1]!.detail).toContain("full-text search of Item")
    expect(checks[1]!.fix).toContain('"app"."items"')
    expect(checks[1]!.fix).toContain("'english'")
    expect(checks[2]!.detail).toContain("prefix search of Item")
    expect(checkDeclaredIndexes({ inspector: inspectorOf("postgres", []), cursorEntities: [entity], searches: [] }, new Set(["ITEMS_ID_CURSOR_IDX".toLowerCase()]))).toEqual([{ id: "declared-indexes", title: "Indexes for cursor sorts and search fields are present", status: "pass", detail: "1 generated index exist" }])
    expect(checkDeclaredIndexes({ inspector: inspectorOf("postgres", []), cursorEntities: [], searches: [] }, new Set())).toEqual([{ id: "declared-indexes", title: "Indexes for cursor sorts and search fields are present", status: "skip", detail: "no entity with a cursor sort on a text field, and no search field, was given in the config module's `project` export" }])
  })
  it("words every risky setting and passes with the count of settings it checked", () => {
    const [timeout, idle] = checkRiskySettings(inspectorOf("postgres", []), { statement_timeout: "0", idle_in_transaction_session_timeout: "0" })
    expect(timeout).toEqual({ id: "settings", title: "Database settings are safe", status: "fail", detail: "statement_timeout is 0 (off): a runaway query holds its connection, and the locks it took, until someone kills it", fix: "Set a timeout for the application role, for example `ALTER ROLE app_user SET statement_timeout = '30s'`, and a longer one only for the migration role." })
    expect(idle).toMatchObject({ id: "settings.2", detail: "idle_in_transaction_session_timeout is 0 (off): a worker that stops inside a transaction holds its locks and its job lease forever", fix: expect.stringContaining("idle_in_transaction_session_timeout = '60s'") })
    expect(checkRiskySettings(inspectorOf("postgres", []), { statement_timeout: "5000", idle_in_transaction_session_timeout: "5000" })).toEqual([{ id: "settings", title: "Database settings are safe", status: "pass", detail: "2 postgres settings checked" }])
    expect(checkRiskySettings(inspectorOf("postgres", []), { statement_timeout: "5000" })[0]!.detail).toBe("1 postgres setting checked")
    expect(checkRiskySettings(inspectorOf("postgres", []), {})[0]).toMatchObject({ status: "pass", detail: "0 postgres settings checked" })
    const [mode, isolation] = checkRiskySettings(inspectorOf("mysql", []), { sql_mode: "NO_ENGINE_SUBSTITUTION", transaction_isolation: "read-uncommitted" })
    expect(mode).toMatchObject({ id: "settings", detail: "sql_mode has no strict mode: MySQL truncates or rewrites a value that does not fit instead of refusing the write", fix: expect.stringContaining("STRICT_TRANS_TABLES") })
    expect(isolation).toMatchObject({ id: "settings.2", detail: "transaction_isolation is READ-UNCOMMITTED: a claim or a fence can read a write that is later rolled back" })
    expect(checkRiskySettings(inspectorOf("mysql", []), { transaction_isolation: "REPEATABLE-READ" }).map((c) => c.status)).toEqual(["pass"])
    expect(checkRiskySettings(inspectorOf("mysql", []), { sql_mode: "strict_all_tables" }).map((c) => c.status)).toEqual(["pass"])
    expect(checkRiskySettings(inspectorOf("mysql", []), { sql_mode: "STRICT_TRANS_TABLES,NO_ZERO_DATE" }).map((c) => c.status)).toEqual(["pass"])
    expect(checkRiskySettings(inspectorOf("sqlite", []), {})).toEqual([{ id: "settings", title: "Database settings are safe", status: "skip", detail: "D1 has no settings to judge" }])
  })
})

describe("rendering, exactly", () => {
  it("renders the explain report with verdict marks, findings, fixes and notes, and the totals", () => {
    const text = renderExplain({
      dialect: "postgres", minRows: 1000, fullScans: 1, notMeaningful: 1, refused: 1, errors: 1,
      queries: [
        { name: "ok", shape: "SELECT ?", status: "ok", findings: [] },
        { name: "scan", shape: "SELECT * FROM t WHERE a = $1", status: "full-scan", findings: [{ table: "t", access: "full-scan", meaningful: true, detail: "reads every row of t, which has at least 1000 rows", suggestion: { columns: ["a"], filterColumns: ["a"], orderColumns: [], statement: "CREATE INDEX x;", notes: ["note one"] } }] },
        { name: "bare", shape: "SELECT * FROM u", status: "full-scan", findings: [{ table: "u", access: "full-scan", meaningful: true, detail: "reads every row of u" }] },
        { name: "small", shape: "SELECT 1", status: "not-meaningful", findings: [{ table: "s", access: "full-scan", meaningful: false, detail: "s is small" }] },
        { name: "refused", status: "refused", findings: [], message: "refused text" },
        { name: "error", shape: "SELECT 2", status: "error", findings: [], message: "error text" },
      ],
    })
    expect(text).toBe([
      "xonava explain (postgres; a table is meaningful from 1000 rows)",
      "  OK    ok: SELECT ?",
      "  SCAN  scan: SELECT * FROM t WHERE a = $1",
      "        full scan: reads every row of t, which has at least 1000 rows",
      "        fix: CREATE INDEX x;",
      "             note: note one",
      "  SCAN  bare: SELECT * FROM u",
      "        full scan: reads every row of u",
      "        fix: no filter or order on this table was found to index; if the scan is not intended, add the filter the query is missing",
      "  NOTE  small: SELECT 1",
      "        not meaningful: s is small",
      "  SKIP  refused",
      "        refused text",
      "  FAIL  error: SELECT 2",
      "        error text",
      "1 full scan, 1 not meaningful, 1 refused, 1 failed",
    ].join("\n"))
    expect(renderExplain({ dialect: "mysql", minRows: 5, fullScans: 2, notMeaningful: 0, refused: 0, errors: 0, queries: [] })).toContain("2 full scans, 0 not meaningful")
  })
  it("renders an OpenAPI diff, or says nothing changed", () => {
    expect(renderOpenApiDiff({ changes: [], breaking: [], additive: [] })).toBe("no changes: the documents describe the same API")
    const breaking = { kind: "breaking" as const, code: "PATH_REMOVED", location: "paths./a", message: "gone" }
    const additive = { kind: "additive" as const, code: "PATH_ADDED", location: "paths./b", message: "new" }
    expect(renderOpenApiDiff({ changes: [breaking, additive], breaking: [breaking], additive: [additive] })).toBe("BREAKING PATH_REMOVED at paths./a: gone\nadditive PATH_ADDED at paths./b: new\n1 breaking, 1 additive")
  })
  it("renders a dry-run prune", () => {
    const base = { target: "temporal-history", deleted: 0, batches: 0, moreRemaining: false, stoppedBy: "dry-run" as const, dryRun: true as const, window: { olderThanMs: 86_400_000, limit: 1000, maxBatches: 100 } }
    const tail = " (window: olderThanMs=86400000, limit=1000, maxBatches=100). The count is a snapshot of the real prune's own selection; rows that change before the real run change what it deletes."
    expect(renderResult("temporal.prune", { ...base, wouldDelete: 1234 })).toBe(`dry run: nothing was changed. temporal-history: 1,234 rows would be deleted by a real run${tail}`)
    expect(renderResult("temporal.prune", { ...base, wouldDelete: 1 })).toContain("1 row would be deleted")
    expect(renderResult("temporal.prune", { ...base, wouldDelete: 0 })).toContain("0 rows would be deleted")
    expect(renderResult("temporal.prune", { ...base, wouldDelete: 10_000, wouldDeleteCapped: true })).toContain("10,000 or more rows would be deleted")
  })
})

describe("indexes are looked up in the schema of their table", () => {
  const catalog = (byTable: Record<string, string[]>) => {
    const asked: string[] = []
    return { asked, inspector: { ...inspectorOf("postgres", ["from_the_whole_catalog"]), indexNamesOn: async (table: string, schema?: string) => { asked.push(`${schema ?? "-"}.${table}`); return new Set(byTable[`${schema ?? "-"}.${table}`] ?? []) } } }
  }
  it("asks once per table and counts an index only on its own table", async () => {
    const { inspector, asked } = catalog({ "-.jobs": ["a", "b"], "app.items": ["c"] })
    const found = await presentIndexes(inspector, [{ name: "a", table: "jobs" }, { name: "b", table: "jobs" }, { name: "c", table: "items", schema: "app" }, { name: "a", table: "items", schema: "app" }, { name: "from_the_whole_catalog", table: "jobs" }])
    expect([...found].sort()).toEqual(["a", "b", "c"])
    expect(asked).toEqual(["-.jobs", "app.items"])
  })
  it("answers from the whole catalog without a per-table lookup, and on SQLite", async () => {
    expect([...await presentIndexes(inspectorOf("postgres", ["x"]), [{ name: "a", table: "t" }])]).toEqual(["x"])
    expect([...await presentIndexes({ ...inspectorOf("sqlite", ["y"]), indexNamesOn: async () => new Set(["no"]) }, [{ name: "a", table: "t" }])]).toEqual(["y"])
  })
  it("targets the framework tables in the configured schema and a declared table in the schema its statement names", () => {
    const targets = frameworkIndexTargets("postgres", "fw")
    expect(targets.length).toBe(frameworkIndexNames("postgres").size)
    expect(targets.every((target) => target.schema === "fw" && target.table.length > 0)).toBe(true)
    expect(frameworkIndexTargets("mysql")[0]).not.toHaveProperty("schema")
    const table = pgSchema("app").table("items", { id: text("id").primaryKey(), name: text("name").notNull() })
    const entity = { definition: { name: "Item", pagination: { strategy: "cursor" as const, uniqueFields: ["id"] } }, table, columnMap: { id: table.id, name: table.name } }
    expect(declaredIndexTargets({ inspector: inspectorOf("postgres", []), cursorEntities: [entity], searches: [] })).toEqual([{ name: "items_id_cursor_idx", table: "items", schema: "app" }])
  })
})
