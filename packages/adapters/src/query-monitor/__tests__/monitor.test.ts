// @ts-nocheck
import { describe, expect, it, vi } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { createQueryMonitor, failureOf, QUERY_DURATION_BUCKETS_MS, recorderOf, type QueryMonitor, type QueryMonitorOptions } from "../monitor"
import { parseShapeFile, ShapeFileError, type QueryShapeFile } from "../shapeFile"

function monitorWithClock(options: Partial<QueryMonitorOptions> = {}) {
  let time = 0
  const monitor = createQueryMonitor({ slowMs: 100, now: () => time, ...options })
  const run = (sql: string, ms: number, outcome: Parameters<ReturnType<ReturnType<typeof recorderOf>["begin"]>>[0] = {}) => {
    const finish = recorderOf(monitor).begin(sql, "postgres")
    time += ms
    finish(outcome)
  }
  return { monitor, run }
}

describe("createQueryMonitor", () => {
  it("aggregates calls, errors, time, rows and a histogram per scope and shape", () => {
    const { monitor, run } = monitorWithClock()
    monitor.runWithin({ kind: "http", key: "GET /things/:id" }, () => {
      run("select a from t where id = 1", 1, { rows: 1 })
      run("select a from t where id = 2", 20000, { rows: 2 })
      run("select a from t where id = 3", 3, { failed: true, error: new Error("boom") })
    })
    run("select a from t where id = 4", 100)
    const { queries, overflow } = monitor.snapshot()
    expect(overflow).toEqual({ calls: 0, errors: 0, totalMs: 0 })
    const expected = new Array<number>(QUERY_DURATION_BUCKETS_MS.length + 1).fill(0)
    expected[0] = 1; expected[2] = 1; expected[expected.length - 1] = 1
    expect(queries).toEqual([
      { dialect: "postgres", scope: { kind: "http", key: "GET /things/:id" }, shape: "select a from t where id = ?", calls: 3, errors: 1, slow: 1, totalMs: 20004, maxMs: 20000, rows: 3, buckets: expected, repeatedContexts: 0, maxRepeats: 0 },
      expect.objectContaining({ scope: { kind: "unattributed", key: "unattributed" }, calls: 1, slow: 1, rows: 0 }),
    ])
    monitor.reset()
    expect(monitor.snapshot().queries).toEqual([])
  })

  it("uses the time a driver reports, counts only the first finish, and ignores rows that are no count", () => {
    const { monitor } = monitorWithClock()
    const finish = recorderOf(monitor).begin("select a from t", "sqlite")
    finish({ durationMs: 7, rows: Number.NaN })
    finish({ durationMs: 500 })
    expect(monitor.snapshot().queries[0]).toMatchObject({ calls: 1, totalMs: 7, rows: 0 })
  })

  it("keeps at most maxShapes and counts the rest", () => {
    const { monitor, run } = monitorWithClock({ maxShapes: 1 })
    run("select a from t", 1)
    run("select b from t", 2, { failed: true, error: {} })
    run("select c from t", 3)
    run("select a from t", 1)
    expect(monitor.snapshot().queries).toHaveLength(1)
    expect(monitor.snapshot().overflow).toEqual({ calls: 2, errors: 1, totalMs: 5 })
  })

  it("reports a repeated shape once, with its count, when the outermost context ends", async () => {
    const repeated = vi.fn()
    const { monitor, run } = monitorWithClock({ repeatedThreshold: 3, onRepeatedQuery: repeated })
    await monitor.runWithin({ kind: "http", key: "GET /a" }, async () => {
      run("select a from t where id = 1", 2)
      await monitor.runWithin({ kind: "operation", key: "thing.get" }, async () => {
        for (let i = 0; i < 4; i += 1) run(`select a from t where id = ${i}`, 2)
        for (let i = 0; i < 9; i += 1) { run("begin", 0); run("commit", 0); run("set local statement_timeout = 5", 0); run("select '", 0) }
      })
      expect(repeated).not.toHaveBeenCalled()
    })
    expect(repeated.mock.calls).toEqual([[{ dialect: "postgres", scope: { kind: "http", key: "GET /a" }, shape: "select a from t where id = ?", count: 5, totalMs: 10 }]])
    expect(monitor.snapshot().queries.filter((query) => query.shape.startsWith("select a"))).toEqual([
      expect.objectContaining({ scope: { kind: "http", key: "GET /a" }, repeatedContexts: 1, maxRepeats: 5 }),
      expect.objectContaining({ scope: { kind: "operation", key: "thing.get" }, repeatedContexts: 1, maxRepeats: 5 }),
    ])
  })

  it("does not report below the threshold (10 by default), and counts each context on its own", () => {
    const repeated = vi.fn()
    const { monitor, run } = monitorWithClock({ onRepeatedQuery: repeated })
    for (const count of [9, 9, 10]) monitor.runWithin({ kind: "job", key: "send" }, () => { for (let i = 0; i < count; i += 1) run("select a from t", 1) })
    expect(repeated).toHaveBeenCalledTimes(1)
    expect(repeated.mock.calls[0]![0]).toMatchObject({ count: 10, scope: { kind: "job", key: "send" } })
  })

  it("returns and throws exactly what the scoped function does, and then stops counting repeats", async () => {
    const repeated = vi.fn()
    const { monitor, run } = monitorWithClock({ repeatedThreshold: 1, onRepeatedQuery: repeated })
    const scope = { kind: "job", key: "k".repeat(500) } as const
    const failure = new Error("no")
    expect(monitor.runWithin(scope, () => 5)).toBe(5)
    expect(() => monitor.runWithin(scope, () => { run("select a from t", 1); throw failure })).toThrow(failure)
    expect(repeated).toHaveBeenCalledTimes(1)
    await expect(monitor.runWithin(scope, async () => { run("select b from t", 1); throw failure })).rejects.toBe(failure)
    expect(repeated).toHaveBeenCalledTimes(2)
    let later: (() => void) | undefined
    await monitor.runWithin(scope, async () => { void new Promise<void>((resolve) => { later = resolve }).then(() => { run("select c from t", 1); monitor.runWithin({ kind: "operation", key: "o" }, () => run("select d from t", 1)) }) })
    later!()
    await new Promise((resolve) => setTimeout(resolve, 0))
    // A statement after its context ended is still attributed; work started there is a context of its own.
    expect(repeated).toHaveBeenCalledTimes(3)
    expect(repeated.mock.calls[2]![0]).toMatchObject({ shape: "select d from t", scope: { kind: "operation", key: "o" } })
    expect(monitor.snapshot().queries[0]!.scope.key).toHaveLength(200)
  })

  it("never lets a callback change anything", async () => {
    const { monitor, run } = monitorWithClock({ slowMs: 0, repeatedThreshold: 1, onSlowQuery: () => { throw new Error("alerting") }, onRepeatedQuery: () => Promise.reject(new Error("alerting")) as never })
    expect(monitor.runWithin({ kind: "job", key: "j" }, () => { run("select a from t", 1); return "ok" })).toBe("ok")
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(monitor.snapshot().queries[0]).toMatchObject({ calls: 1, slow: 1 })
  })

  it("reports a slow statement with its rows and the class and code of its error", () => {
    const slow = vi.fn()
    const { run } = monitorWithClock({ onSlowQuery: slow })
    run("select a from t", 99)
    run("select a from t", 100, { rows: 4 })
    run("select a from t", 101, { failed: true, error: Object.assign(new TypeError("x"), { code: "57014" }) })
    expect(slow.mock.calls.map(([event]) => event)).toEqual([
      { dialect: "postgres", scope: { kind: "unattributed", key: "unattributed" }, shape: "select a from t", durationMs: 100, rows: 4 },
      { dialect: "postgres", scope: { kind: "unattributed", key: "unattributed" }, shape: "select a from t", durationMs: 101, error: { errorClass: "TypeError", errorCode: "57014" } },
    ])
  })

  it("fails closed on a bad option or a monitor it did not create", () => {
    for (const options of [{ slowMs: -1 }, { slowMs: Number.NaN }, { slowMs: 1, maxShapes: 0 }, { slowMs: 1, repeatedThreshold: 1.5 }]) expect(() => createQueryMonitor(options)).toThrow(ConfigurationError)
    const real = createQueryMonitor({ slowMs: 0 })
    for (const forged of [{ ...real }, JSON.parse(JSON.stringify(real)) as QueryMonitor, {} as QueryMonitor]) expect(() => recorderOf(forged)).toThrow(ConfigurationError)
  })

  it("never fails a statement because recording failed", () => {
    const monitor = createQueryMonitor({ slowMs: 0, now: () => { throw new Error("clock") } })
    expect(() => recorderOf(monitor).begin("select 1", "postgres")({})).not.toThrow()
  })
})

describe("failureOf", () => {
  it.each([
    [{ code: "ER_DUP_ENTRY", message: "Duplicate entry 'x'" }, "mysql", { errorClass: "Object", errorCode: "ER_DUP_ENTRY" }],
    [{ code: "PROTOCOL_CONNECTION_LOST" }, "mysql", { errorClass: "Object", errorCode: "PROTOCOL_CONNECTION_LOST" }],
    [{ code: "a secret code" }, "postgres", { errorClass: "Object" }],
    [new Error("D1_ERROR: UNIQUE constraint failed: t.a: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)"), "sqlite", { errorClass: "Error", errorCode: "SQLITE_CONSTRAINT" }],
    [new Error("value SQLITE_secret"), "sqlite", { errorClass: "Error" }],
    [{ constructor: { name: "has a value in it" } }, "postgres", { errorClass: "Error" }],
    ["a thrown string", "postgres", { errorClass: "Error" }],
  ] as const)("reads %o as %o", (error, dialect, expected) => {
    expect(failureOf(error, dialect)).toEqual(expected)
  })

  it("survives an error whose members throw", () => {
    expect(failureOf(new Proxy({}, { get: () => { throw new Error("trap") } }), "postgres")).toEqual({ errorClass: "Error" })
  })
})

describe("the exported shape file", () => {
  const exported = (): QueryShapeFile => {
    const { monitor, run } = monitorWithClock()
    monitor.runWithin({ kind: "http", key: "GET /t" }, () => run("select a from t where b = 1", 200, { rows: 3 }))
    run("begin", 1)
    run("select a from t where b ? 'k'", 1)
    run(`select ${"a, ".repeat(2000)}a from t`, 1)
    return monitor.exportShapes()
  }

  it("holds only the statements that can be planned, and reads back", () => {
    const file = exported()
    expect(file).toEqual({ format: "xonava.query-shapes", version: 1, slowMs: 100, queries: [{ dialect: "postgres", scope: { kind: "http", key: "GET /t" }, shape: "select a from t where b = ?", calls: 1, errors: 0, totalMs: 200, maxMs: 200, rows: 3 }] })
    expect(parseShapeFile(JSON.stringify(file))).toEqual(file)
  })

  it.each<[string, () => string]>([
    ["not JSON", () => "{"],
    ["another format", () => JSON.stringify({ ...exported(), format: "x" })],
    ["an unknown version", () => JSON.stringify({ ...exported(), version: 2 })],
    ["an array", () => "[]"],
    ["no threshold", () => JSON.stringify({ ...exported(), slowMs: -1 })],
    ["no list", () => JSON.stringify({ ...exported(), queries: {} })],
    ["too many", () => JSON.stringify({ ...exported(), queries: new Array(10_001).fill(0) })],
    ["too large", () => " ".repeat(8 * 1024 * 1024 + 1)],
    ["a null entry", () => JSON.stringify({ ...exported(), queries: [null] })],
  ] as const)("refuses a file with %s", (_name, text) => {
    expect(() => parseShapeFile(text())).toThrow(ShapeFileError)
  })

  it.each([
    { shape: "drop table t" }, { shape: "select a from t; select b from t" }, { shape: "select a from t where b = 'x'" }, { shape: 5 },
    { dialect: "oracle" }, { scope: { kind: "other", key: "k" } }, { scope: { kind: "http", key: "a\u001b[2J" } }, { scope: { kind: "http", key: "" } }, { scope: null },
    { calls: "1" }, { maxMs: -1 }, { rows: undefined },
  ])("refuses the whole file for one entry with %o", (change) => {
    const file = exported()
    const text = JSON.stringify({ ...file, queries: [file.queries[0], { ...file.queries[0], ...change }] })
    expect(() => parseShapeFile(text)).toThrow(/entry 2/)
  })

  it("never quotes the content of a refused file", () => {
    const file = exported()
    expect(() => parseShapeFile(JSON.stringify({ ...file, queries: [{ ...file.queries[0], shape: "drop table zqv1" }] }))).toThrow(expect.objectContaining({ message: expect.not.stringContaining("zqv1") }))
  })
})
