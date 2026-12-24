import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import type { OperationsConfig } from "@xonava/core/admin"
import { EXIT, parseCommandLine, runCli, UsageError, type DoctorProject, type LoadedOperations } from ".."
import { renderExplainShapes } from "../render"
import type { DatabaseInspector } from "../../explain"
import type { PlanDialect, ReadPlan } from "../../explain/planReaders"
import type { QueryShapeFile, RecordedShape } from "../../query-monitor/shapeFile"

const config = { environment: { persistence: { dialect: "postgres", capabilities: {} }, services: {} }, operator: () => ({}), authorize: () => ({ allowed: true }) } as unknown as OperationsConfig
const scan: ReadPlan = { accesses: [{ table: "orders", kind: "full-scan", index: null, label: "Seq Scan on orders" }], text: "Seq Scan orders" }
const lookup: ReadPlan = { accesses: [{ table: "orders", kind: "index-lookup", index: "i", label: "Index Scan" }], text: "Index Scan orders" }

const entry = (shape: string, change: Partial<RecordedShape> = {}): RecordedShape => ({ dialect: "postgres", scope: { kind: "http", key: "GET /orders" }, shape, calls: 4, errors: 0, totalMs: 800, maxMs: 300, rows: 9, ...change })
const file = (queries: RecordedShape[]): string => JSON.stringify({ format: "xonava.query-shapes", version: 1, slowMs: 100, queries } satisfies QueryShapeFile)

function inspectorOf(dialect: PlanDialect, plan: () => ReadPlan = () => scan) {
  const planned: Array<[string, unknown]> = []
  const inspector: DatabaseInspector = {
    dialect,
    explain: vi.fn(async (sql, params) => { planned.push([sql, params]); return plan() }),
    ...(dialect === "postgres" ? { explainGeneric: vi.fn(async (sql: string, count: number) => { planned.push([sql, count]); return plan() }) } : {}),
    countUpTo: async () => 5000,
    objectNames: async () => new Set<string>(),
    settings: async () => ({}),
  }
  return { inspector, planned }
}

function io(text: string | undefined, project: DoctorProject) {
  const out: string[] = []
  const err: string[] = []
  const loaded: LoadedOperations = { config, project }
  return { out, err, io: { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t), signal: new AbortController().signal, loadConfig: async () => loaded, readText: async () => { if (text === undefined) throw new Error("ENOENT"); return text } } }
}
const run = async (text: string | undefined, project: DoctorProject, ...flags: string[]) => {
  const world = io(text, project)
  const code = await runCli(["--config", "c", "explain", "--from", "shapes.json", ...flags], world.io)
  return { code, out: world.out.join(""), err: world.err.join("") }
}

describe("xonava explain --from", () => {
  it("parses its flags, and refuses --slow-ms without a file", () => {
    expect(parseCommandLine(["--config", "c", "explain", "--from", "f.json", "--slow-ms", "5", "--min-rows", "7"])).toMatchObject({ kind: "explain", from: "f.json", slowMs: 5, minRows: 7 })
    expect(() => parseCommandLine(["--config", "c", "explain", "--slow-ms", "5"])).toThrow(UsageError)
    expect(() => parseCommandLine(["--config", "c", "explain", "--from", "f", "--slow-ms", "0"])).toThrow(UsageError)
  })

  it("names the route, table, filter and order columns and a suggested index, and exits 9", async () => {
    const { inspector, planned } = inspectorOf("postgres")
    const result = await run(file([entry(`select "id" from "orders" where ("orders"."status" = ? and "orders"."total" > ?) order by "orders"."total" limit ?`), entry("select id from orders where id = ?", { maxMs: 99 })]), { inspector })
    expect(result.code).toBe(EXIT.findings)
    expect(planned).toEqual([[`select "id" from "orders" where ("orders"."status" = $1 and "orders"."total" > $2) order by "orders"."total" limit $3`, 3]])
    expect(result.out).toContain("FULL-SCAN http GET /orders: 4 calls, max 300 ms")
    expect(result.out).toContain("table orders; filter columns: status, total; order columns: none")
    expect(result.out).toContain(`suggested index (not applied): CREATE INDEX "orders_status_total_idx" ON "orders" ("status", "total");`)
    expect(result.out).toContain("generic plans")
    expect(result.out).toContain("1 planned, 1 below the threshold, 1 full scans, 0 not planned.")
  })

  it("writes the placeholders each database reads, without a row lock, and prints JSON", async () => {
    const my = inspectorOf("mysql", () => lookup)
    const shapes = [
      "select a from t where b in (?+) and c = ? limit ? offset ? for update skip locked",
      "with due as (select id from t where s = ? for update) update t set s = ? from due where t.id = due.id",
      "select a from t where b = ? lock in share mode",
    ]
    const result = await run(file(shapes.map((shape) => entry(shape, { dialect: "mysql" }))), { inspector: my.inspector }, "--json")
    expect(result.code).toBe(EXIT.ok)
    expect(my.planned).toEqual([
      ["select a from t where b in (?) and c = ? limit ? offset ?", ["1", "1", 1, 1]],
      ["with due as (select id from t where s = ?) update t set s = ? from due where t.id = due.id", ["1", "1"]],
      ["select a from t where b = ?", ["1"]],
    ])
    expect(JSON.parse(result.out)).toMatchObject({ ok: true, action: "explain", exitCode: 0, result: { dialect: "mysql", slowMs: 100, skipped: 0, fullScans: 0, errors: 0, queries: [{ status: "ok", meanMs: 200 }, {}, {}] } })
  })

  it("plans from the threshold the operator gives", async () => {
    const { inspector, planned } = inspectorOf("sqlite", () => lookup)
    const result = await run(file([entry("select a from t where b = ?", { dialect: "sqlite", maxMs: 1 })]), { inspector }, "--slow-ms", "1")
    expect(result.code).toBe(EXIT.ok)
    expect(planned).toHaveLength(1)
  })

  it("reports a statement it cannot plan without the driver's message, and exits 6", async () => {
    const failing = inspectorOf("postgres", () => { throw Object.assign(new Error("zqv1 is not a column"), { code: "42703" }) })
    const result = await run(file([entry("select a from t where b = ?")]), { inspector: failing.inspector })
    expect(result.code).toBe(EXIT.configuration)
    expect(result.out).toContain("(42703)")
    expect(result.out).not.toContain("zqv1")
    for (const project of [{ inspector: inspectorOf("mysql").inspector }, { inspector: { ...inspectorOf("postgres").inspector, explainGeneric: undefined } }]) {
      expect((await run(file([entry("select a from t where b = ?")]), project as DoctorProject)).code).toBe(EXIT.configuration)
    }
  })

  it("refuses a file it cannot trust before it loads the database, with exit 2", async () => {
    for (const text of [undefined, "{", file([entry("delete from t; drop table t")]), " ".repeat(8 * 1024 * 1024 + 1)]) {
      const { inspector, planned } = inspectorOf("postgres")
      const result = await run(text, { inspector })
      expect(result.code).toBe(EXIT.usage)
      expect(planned).toEqual([])
    }
  })

  it("needs an inspector", async () => {
    expect((await run(file([]), {})).code).toBe(EXIT.configuration)
  })
})

describe("xonava explain --from, its output and refusals", () => {
  it("renders a report line for line", () => {
    const suggestion = { columns: ["a", "b", "c"], filterColumns: ["a", "b"], orderColumns: ["c", "d"], statement: "CREATE INDEX x;", notes: ["n1", "n2"] }
    const bare = { ...suggestion, filterColumns: [], orderColumns: [], notes: [] }
    const scope = { kind: "job" as const, key: "j" }
    const finding = { table: "t", access: "full-scan" as const, meaningful: true, detail: "reads t" }
    expect(renderExplainShapes({
      dialect: "postgres", minRows: 10, slowMs: 5, caveat: "caveat.", skipped: 2, fullScans: 1, notMeaningful: 0, errors: 1,
      queries: [
        { scope, shape: "select 1", calls: 3, maxMs: 7.6, meanMs: 1, status: "full-scan", findings: [{ ...finding, suggestion }, { ...finding, suggestion: bare }, finding] },
        { scope, shape: "select 2", calls: 1, maxMs: 1, meanMs: 1, status: "error", findings: [], message: "not planned" },
      ],
    })).toBe([
      "xonava explain --from (postgres; statements from 5 ms; a table is meaningful from 10 rows)", "caveat.",
      "", "FULL-SCAN job j: 3 calls, max 8 ms", "  select 1",
      "  reads t", "  table t; filter columns: a, b; order columns: c, d", "  suggested index (not applied): CREATE INDEX x;", "  note: n1", "  note: n2",
      "  reads t", "  table t; filter columns: none; order columns: none", "  suggested index (not applied): CREATE INDEX x;",
      "  reads t",
      "", "ERROR job j: 1 calls, max 1 ms", "  select 2", "  not planned",
      "", "2 planned, 2 below the threshold, 1 full scans, 1 not planned.",
    ].join("\n"))
  })

  it("reads the file from disk, up to the size limit and not beyond", async () => {
    const directory = await mkdtemp(join(tmpdir(), "shapes-"))
    try {
      const path = join(directory, "shapes.json")
      const text = file([])
      await writeFile(path, `${text}${" ".repeat(8 * 1024 * 1024 - text.length)}`)
      const world = io(undefined, { inspector: inspectorOf("postgres").inspector })
      const { readText: _unused, ...disk } = world.io
      expect(await runCli(["--config", "c", "explain", "--from", path], disk)).toBe(EXIT.ok)
      await writeFile(path, `${text}${" ".repeat(8 * 1024 * 1024 - text.length + 1)}`)
      expect(await runCli(["--config", "c", "explain", "--from", path], disk)).toBe(EXIT.usage)
      expect(world.err.join("")).toContain("is larger than 8388608 bytes")
    } finally { await rm(directory, { recursive: true, force: true }) }
  })

  it("says why it refused or could not start", async () => {
    const { inspector } = inspectorOf("postgres")
    expect((await run(undefined, { inspector })).err).toContain('file "shapes.json" could not be read')
    expect((await run(file([]), {})).err).toContain("has no `inspector`")
    const none = io(file([]), {})
    expect(await runCli(["--config", "c", "explain", "--from", "f"], { ...none.io, loadConfig: async () => ({ config }) as LoadedOperations })).toBe(EXIT.configuration)
    expect(none.err.join("")).toContain("has no `inspector`")
    const broken = io(file([]), { inspector })
    expect(await runCli(["--config", "c", "explain", "--from", "f"], { ...broken.io, loadConfig: async () => ({ config: {} as OperationsConfig, project: { inspector } }) })).toBe(EXIT.configuration)
    expect(broken.err.join("")).not.toBe("")
  })

  it("passes the row threshold on, and reports a full scan as not ok in JSON", async () => {
    const shapes = file([entry("select a from t where b = ?")])
    const small = await run(shapes, { inspector: inspectorOf("postgres").inspector }, "--min-rows", "6000", "--json")
    expect(JSON.parse(small.out)).toMatchObject({ ok: true, result: { minRows: 6000, fullScans: 0, notMeaningful: 1 } })
    const found = await run(shapes, { inspector: inspectorOf("postgres").inspector }, "--json")
    expect(JSON.parse(found.out)).toMatchObject({ ok: false, exitCode: EXIT.findings })
  })

  it("names the flag it refuses", () => {
    expect(() => parseCommandLine(["--config", "c", "explain", "--yes"])).toThrow("--yes does not apply to explain, which only reads")
    expect(() => parseCommandLine(["--config", "c", "explain", "--slow-ms", "5"])).toThrow("--slow-ms selects recorded statements, so it needs --from")
    expect(() => parseCommandLine(["--config", "c", "explain", "--from", "f", "--min-rows", "x"])).toThrow("min-rows")
    expect(() => parseCommandLine(["--config", "c", "explain", "--from", "f", "--slow-ms", "x"])).toThrow("slow-ms")
  })
})
