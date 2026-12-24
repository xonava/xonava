// @ts-nocheck
import { EventEmitter } from "node:events"
import { describe, expect, it, vi } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { monitorD1 } from "../d1"
import { createQueryMonitor, type QueryMonitor } from "../monitor"
import { monitorMySql } from "../mysql"
import { monitorPg } from "../pg"

type Fn = (...args: any[]) => any // eslint-disable-line @typescript-eslint/no-explicit-any
const monitorOf = () => createQueryMonitor({ slowMs: 0 })
const rows = (monitor: QueryMonitor) => monitor.snapshot().queries.map((query) => [query.shape, query.calls, query.errors, query.rows])
const tick = () => new Promise((resolve) => setImmediate(resolve))

describe("monitorPg", () => {
  const client = (query: Fn) => ({ query })

  it("passes arguments, results and the very error through, in promise and callback form", async () => {
    const monitor = monitorOf()
    const result = { rowCount: 2, rows: [] }
    const failure = Object.assign(new Error("x"), { code: "23505" })
    const inner = vi.fn((config: unknown, values?: unknown, callback?: Fn) => {
      const done = typeof values === "function" ? values as Fn : callback ?? (config as { callback?: Fn }).callback
      const text = typeof config === "string" ? config : (config as { text: string }).text
      if (text === "select throw") throw failure
      if (done === undefined) return text === "select fail" ? Promise.reject(failure) : Promise.resolve([result, result])
      done(text === "select fail" ? failure : undefined, result, "extra")
      return undefined
    })
    const wrapped = monitorPg(monitor, client(inner))
    expect(await wrapped.query("select 1", [5])).toEqual([result, result])
    expect(inner.mock.calls[0]).toEqual(["select 1", [5]])
    await expect(wrapped.query("select fail")).rejects.toBe(failure)
    const callback = vi.fn()
    wrapped.query("select 2", callback)
    wrapped.query("select 2", [], callback)
    const config = { text: "select 3", callback }
    wrapped.query(config)
    expect(config.callback).toBe(callback)
    wrapped.query("select fail", callback)
    expect(callback.mock.calls).toEqual([[undefined, result, "extra"], [undefined, result, "extra"], [undefined, result, "extra"], [failure, result, "extra"]])
    expect(() => wrapped.query("select throw")).toThrow(failure)
    expect(rows(monitor)).toEqual([["select ?", 4, 0, 10], ["select fail", 2, 2, 0], ["select throw", 1, 1, 0]])
  })

  it("leaves a missing statement to the driver, and knows a prepared name run without its text", async () => {
    const monitor = monitorOf()
    const inner = vi.fn((_config?: unknown) => Promise.resolve({ rows: [1] }))
    const wrapped = monitorPg(monitor, client(inner))
    await wrapped.query(null)
    await wrapped.query({ name: "n", text: "select a from t" })
    await wrapped.query({ name: "n" })
    await wrapped.query({ name: "unknown" })
    expect(rows(monitor)).toEqual([["select a from t", 2, 0, 2], ["unparsable", 1, 0, 1]])
  })

  it("observes a query object through its own handlers", () => {
    const monitor = monitorOf()
    const handled: string[] = []
    const make = (text: string, extra: { callback?: Fn } = {}) => ({ text, submit() {}, handleDataRow() { handled.push("row") }, handleError() { handled.push("error") }, handleReadyForQuery() { handled.push("ready") }, ...extra })
    const inner = vi.fn((config: unknown) => config)
    const wrapped = monitorPg(monitor, client(inner))
    const ok = make("select a from t")
    expect(wrapped.query(ok)).toBe(ok)
    ok.handleDataRow(); ok.handleDataRow(); ok.handleReadyForQuery()
    const bad = make("select b from t")
    wrapped.query(bad)
    bad.handleError()
    bad.handleReadyForQuery()
    const cursor = { submit() {}, cursor: { text: "select c from t" }, handleReadyForQuery() {} }
    wrapped.query(cursor)
    cursor.handleReadyForQuery()
    const callback = vi.fn()
    const own = make("select d from t", { callback })
    wrapped.query(own)
    ;(own.callback as Fn)(null, { rowCount: 3 })
    wrapped.query(make("select e from t"), callback)
    expect(handled).toEqual(["row", "row", "ready", "error", "ready"])
    expect(callback).toHaveBeenCalledTimes(1)
    expect(rows(monitor)).toEqual([["select a from t", 1, 0, 2], ["select b from t", 1, 1, 0], ["select c from t", 1, 0, 0], ["select d from t", 1, 0, 3]])
  })

  it("instruments each client of a pool once, whether it comes by callback or promise", async () => {
    const monitor = monitorOf()
    const one = client(async () => ({ rowCount: 1 }))
    const release = () => undefined
    let fail = false
    const pool = {
      totalCount: 0,
      query: () => undefined,
      connect(callback?: Fn) {
        if (callback === undefined) return Promise.resolve(one)
        return fail ? callback(new Error("no"), undefined, release) : callback(undefined, one, release)
      },
    }
    monitorPg(monitor, pool)
    expect(monitorPg(monitor, pool)).toBe(pool)
    await (await (pool.connect() as Promise<typeof one>)).query("select 1" as never)
    const got: unknown[] = []
    pool.connect((error: unknown, connected: typeof one, done: unknown) => got.push(error, connected, done))
    expect(got).toEqual([undefined, one, release])
    fail = true
    pool.connect((error: Error) => got.push(error.message))
    expect(got.at(-1)).toBe("no")
    await one.query("select 1" as never)
    expect(rows(monitor)).toEqual([["select ?", 2, 0, 2]])
  })

  it("refuses a second monitor and an object that is no client", () => {
    const wrapped = monitorPg(monitorOf(), client(() => undefined))
    expect(() => monitorPg(monitorOf(), wrapped)).toThrow(ConfigurationError)
    expect(() => monitorPg(monitorOf(), {})).toThrow(ConfigurationError)
  })
})

describe("monitorMySql", () => {
  /** A core connection as mysql2 has it: a command object that takes a callback or emits events. */
  function connection() {
    const sent: unknown[][] = []
    const send = vi.fn((...args: unknown[]) => {
      sent.push(args)
      if ((args[0] as string) === "throw") throw new TypeError("bad parameter")
      if (typeof args[0] === "object" && "emit" in (args[0] as object)) return args[0]
      const command = new EventEmitter() as EventEmitter & { done?: Fn | undefined; sql: unknown }
      command.sql = args[0]
      command.done = args.slice(1).find((arg) => typeof arg === "function") as Fn | undefined
      return command
    })
    return { query: send, execute: send, sent, send }
  }

  it("wraps the callback of query and execute, reading the statement before the driver formats it", () => {
    const monitor = monitorOf()
    const core = connection()
    const wrapped = monitorMySql(monitor, core)
    const callback = vi.fn()
    const first = wrapped.query("select a from t where b = ?", [1], callback) as unknown as { done: Fn }
    first.done(null, [1, 2], "fields")
    ;(wrapped.execute({ sql: "update t set a = ?" }, callback) as unknown as { done: Fn }).done(null, { affectedRows: 3 })
    const failure = Object.assign(new Error("x"), { code: "ER_DUP_ENTRY" })
    ;(wrapped.query("insert into t (a) values (?)", callback) as unknown as { done: Fn }).done(failure)
    expect(callback.mock.calls).toEqual([[null, [1, 2], "fields"], [null, { affectedRows: 3 }], [failure, undefined]])
    expect(() => wrapped.query("throw")).toThrow("bad parameter")
    wrapped.query(undefined as never)
    expect(rows(monitor)).toEqual([["select a from t where b = ?", 1, 0, 2], ["update t set a = ?", 1, 0, 3], ["insert into t (a) values (?+)", 1, 1, 0], ["throw", 1, 1, 0]])
  })

  it("observes a command without a callback through emit, adding no listener", () => {
    const monitor = monitorOf()
    const wrapped = monitorMySql(monitor, connection())
    const stream = wrapped.query("select a from t") as unknown as EventEmitter
    stream.emit("result", { a: 1 })
    stream.emit("result", new (class ResultSetHeader { affectedRows = 4 })())
    stream.emit("fields", [])
    stream.emit("end")
    const failed = wrapped.query("select b from t") as unknown as EventEmitter
    expect(failed.listenerCount("error")).toBe(0)
    expect(() => failed.emit("error", new Error("unhandled"))).toThrow("unhandled")
    failed.emit("end")
    expect(rows(monitor)).toEqual([["select a from t", 1, 0, 5], ["select b from t", 1, 1, 0]])
  })

  it("wraps the callback of a ready command, as pool.query passes it", () => {
    const monitor = monitorOf()
    const core = connection()
    const wrapped = monitorMySql(monitor, core)
    const onResult = vi.fn()
    const command = { sql: "select a from t", onResult, emit: () => true }
    wrapped.query(command as never)
    ;(command.onResult as Fn)(null, [1])
    expect(onResult).toHaveBeenCalledWith(null, [1])
    const events = new EventEmitter() as EventEmitter & { sql: string }
    events.sql = "select b from t"
    wrapped.query(events as never)
    events.emit("end")
    expect(rows(monitor)).toEqual([["select a from t", 1, 0, 1], ["select b from t", 1, 0, 0]])
  })

  it("finds the core object under the promise API, and instruments each pooled connection once", () => {
    const monitor = monitorOf()
    const pooled = connection()
    const callbacks: unknown[] = []
    let fail = false
    const corePool = { getConnection(callback?: Fn) { callbacks.push(callback); return callback === undefined ? "none" : fail ? callback(new Error("no")) : callback(null, pooled) } }
    const promisePool = { pool: corePool }
    expect(monitorMySql(monitor, promisePool)).toBe(promisePool)
    const got: unknown[] = []
    corePool.getConnection((error: unknown, one: unknown) => got.push(error, one))
    corePool.getConnection((error: unknown, one: unknown) => got.push(error, one))
    expect(corePool.getConnection()).toBe("none")
    fail = true
    corePool.getConnection((error: Error) => got.push(error.message))
    expect(got).toEqual([null, pooled, null, pooled, "no"])
    ;(pooled.query("select 1", () => undefined) as unknown as { done: Fn }).done(null, [])
    expect(rows(monitor)).toEqual([["select ?", 1, 0, 0]])
    const single = { connection: connection() }
    monitorMySql(monitor, single)
    ;(single.connection.query("select 2", () => undefined) as unknown as { done: Fn }).done(null, [1])
    expect(rows(monitor)).toEqual([["select ?", 2, 0, 1]])
  })

  it("refuses a second monitor and an object that is no connection", () => {
    const first = monitorOf()
    const core = connection()
    monitorMySql(first, core)
    expect(monitorMySql(first, core)).toBe(core)
    expect(() => monitorMySql(monitorOf(), core)).toThrow(ConfigurationError)
    expect(() => monitorMySql(monitorOf(), {})).toThrow(ConfigurationError)
  })
})

describe("monitorD1", () => {
  function database() {
    const failure = new Error("D1_ERROR: SQLITE_CONSTRAINT")
    const statement = (sql: string, params: unknown[] = []): any => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
      sql, params,
      bind: (...values: unknown[]) => statement(sql, values),
      all: async () => { if (sql.startsWith("insert")) throw failure; return { results: [1, 2], meta: { changes: 0 } } },
      run: async () => ({ results: [], meta: { changes: 3 } }),
      first: async (column?: string) => column === "none" ? null : { a: 1 },
      raw: async (options?: unknown) => options === undefined ? [[1]] : {},
    })
    const batch = vi.fn(async (list: Array<{ sql: string }>) => {
      if (list.some((one) => one.sql.startsWith("insert"))) throw failure
      return list.map((_one, i) => ({ results: [], meta: i === 0 ? { changes: 1, duration: 40 } : { changes: 2 } }))
    })
    let execFails = false
    const db = {
      name: "DB",
      prepare: (sql: string) => statement(sql),
      batch,
      exec: async (_sql: string) => { if (execFails) throw failure; execFails = true; return { count: 1 } },
      withSession(_mode?: string) { return database().db },
      other() { return this.name },
    }
    return { db, batch, failure }
  }

  it("records every statement method and returns what the driver returned", async () => {
    const monitor = monitorOf()
    const { db, failure } = database()
    const wrapped = monitorD1(monitor, db)
    const select = wrapped.prepare("select a from t where b = 'x'").bind(1)
    expect((await select.all()).results).toEqual([1, 2])
    await select.run()
    expect(await select.first()).toEqual({ a: 1 })
    expect(await select.first("none")).toBeNull()
    expect(await select.raw()).toEqual([[1]])
    await select.raw({})
    await expect(wrapped.prepare("insert into t values (1)").all()).rejects.toBe(failure)
    expect(await wrapped.exec("vacuum")).toEqual({ count: 1 })
    await expect(wrapped.exec("vacuum")).rejects.toBe(failure)
    await wrapped.withSession("first-primary").prepare("delete from t").run()
    expect(wrapped.other()).toBe("DB")
    expect(wrapped.name).toBe("DB")
    expect(rows(monitor)).toEqual([["select a from t where b = ?", 6, 0, 7], ["insert into t values (?+)", 1, 1, 0], ["vacuum", 2, 1, 0], ["delete from t", 1, 0, 3]])
  })

  it("hands one batch of the driver's own statements to the driver", async () => {
    const monitor = monitorOf()
    const { db, batch, failure } = database()
    const wrapped = monitorD1(monitor, db)
    const foreign = db.prepare("delete from u")
    await wrapped.batch([wrapped.prepare("delete from t where a = ?").bind(1), foreign])
    expect(batch).toHaveBeenCalledTimes(1)
    expect(batch.mock.calls[0]![0]).toEqual([expect.objectContaining({ sql: "delete from t where a = ?", params: [1] }), foreign])
    expect(batch.mock.calls[0]![0][1]).toBe(foreign)
    await wrapped.batch([wrapped.prepare("update t set a = 1"), wrapped.prepare("update t set a = 2")])
    await expect(wrapped.batch([wrapped.prepare("insert into t values (1)"), foreign])).rejects.toBe(failure)
    expect(monitor.snapshot().queries.map((query) => [query.shape, query.calls, query.errors, query.rows])).toEqual([["delete from t where a = ?", 1, 0, 1], ["update t set a = ?", 2, 0, 3], ["insert into t values (?+)", 1, 1, 0]])
    expect(monitor.snapshot().queries[0]!.totalMs).toBe(40)
  })

  it("refuses a binding it already wrapped and an object that is no binding", () => {
    const wrapped = monitorD1(monitorOf(), database().db)
    expect(() => monitorD1(monitorOf(), wrapped)).toThrow(ConfigurationError)
    expect(() => monitorD1(monitorOf(), {})).toThrow(ConfigurationError)
  })

  it("lets the statements of one caller stay its own", async () => {
    const monitor = monitorOf()
    const wrapped = monitorD1(monitor, database().db)
    await Promise.all(["a", "b"].map((key) => monitor.runWithin({ kind: "job", key }, async () => { await tick(); await wrapped.prepare("select a from t").all() })))
    expect(monitor.snapshot().queries.map((query) => query.scope.key)).toEqual(["a", "b"])
  })
})
