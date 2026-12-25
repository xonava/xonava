import { describe, expect, it } from "vitest"
import { defineBulk, type BulkImportOptions } from "../definition"
import { createBulkExportJob } from "../exportJob"
import { createBulkImportJob, validateBulkImport, type BulkImportPayload } from "../importJob"
import type { BulkPageSource, BulkRowPlan, BulkRowTarget } from "../targets"
import { addRowError, bulkErrorReport, bulkRowMessage, emptyImportCheckpoint, MAX_BULK_ERROR_BYTES, type BulkImportCheckpoint } from "../report"
import { decode, failureCode, fakeJob, memoryObjects } from "./fakes"

const entity = { name: "fake_item", primaryKey: "id", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, sku: { type: "string" }, qty: { type: "number" }, on: { type: "boolean" }, meta: { type: "json" } } }
const definitionOf = (options: Partial<BulkImportOptions> = {}) => defineBulk({ moduleKey: "m", entity }, {
  import: { mode: "create", fields: ["sku", "qty", "on", "meta"], optional: ["on", "meta"], maxRows: 100, batchSize: 2, onError: "continue", ...(options.mode && options.mode !== "create" ? { key: "sku" } : {}), ...options },
})

/** A target that keeps rows and, like the real one, answers a repeated idempotency key without writing again. */
function fakeTarget(options: { allowed?: () => boolean; crash?: () => void } = {}) {
  const rows = new Map<string, Record<string, unknown>>()
  const receipts = new Set<string>()
  const log: string[] = []
  const target: BulkRowTarget<string> = {
    authorize: () => Promise.resolve(options.allowed?.() === false ? null : "session"),
    plan(_session, rules, row) {
      const sku = row.values.sku as string
      if (rows.has(sku)) return Promise.resolve({ action: "update", id: sku, version: rows.get(sku)!.version as number })
      return Promise.resolve(rules.mode === "upsert" ? { action: "create" } : { ok: false, code: "NOT_FOUND" })
    },
    check: (_session, _plan, row) => Promise.resolve((row.values.qty as number) < 0 ? { ok: false, code: "VALIDATION_ERROR", column: "qty" } : { ok: true }),
    async write(session, plan: BulkRowPlan, row, key) {
      log.push(`${plan.action}:${row.row}`)
      if (!receipts.has(key)) {
        const checked = await target.check(session, plan, row)
        if (!checked.ok) return checked
        const sku = row.values.sku as string
        const current = rows.get(sku)
        if (plan.action === "update" && current!.version !== plan.version) return { ok: false, code: "CONFLICT" }
        rows.set(sku, { ...current, ...row.values, version: ((current?.version as number | undefined) ?? 0) + 1 })
        receipts.add(key)
      }
      options.crash?.()
      return { ok: true }
    },
  }
  return { target, rows, receipts, log }
}

const csv = "sku,qty,on,meta\na,1,true,\"{\"\"k\"\":1}\"\nb,-1,,\nc,3,false,x\nd,4,,\ne,5,,\n"

function importRun(text = csv, options: Partial<BulkImportOptions> = {}, target = fakeTarget()) {
  const objects = memoryObjects()
  const fake = fakeJob()
  const definition = definitionOf(options)
  const payload: BulkImportPayload = { moduleKey: "m", format: "csv", source: objects.add("in", text) }
  const job = createBulkImportJob({ definition, objects: objects.store, target: target.target, ...fake.stores })
  return { objects, fake, definition, payload, job, target, run: () => job.execute(fake.context(payload)) }
}

describe("import job", () => {
  it("writes each row once, converts CSV text to field types and records refusals without values", async () => {
    const { run, target, fake } = importRun()
    expect(await run()).toEqual({ success: true, data: { rows: 5, created: 4, updated: 0, failed: 1 } })
    expect([...target.rows.values()].map(({ version: _version, ...row }) => row)).toEqual([
      { sku: "a", qty: 1, on: true, meta: { k: 1 } }, { sku: "c", qty: 3, on: false, meta: "x" }, { sku: "d", qty: 4 }, { sku: "e", qty: 5 },
    ])
    const checkpoint = fake.checkpoint<BulkImportCheckpoint>()
    expect(checkpoint).toMatchObject({ totalRows: 5, row: 5, offset: csv.length, errors: [[2, "VALIDATION_ERROR", "qty"]] })
    expect(bulkErrorReport(checkpoint)).toBe('{"row":2,"column":"qty","code":"VALIDATION_ERROR","message":"The row is not valid"}\n')
  })

  it.each(["create", "upsert"] as const)("after a crash at every step of a %s import, ends with the same rows and counts", async (mode) => {
    for (let crashAt = 1; ; crashAt += 1) {
      let step = 0
      const crash = (): void => {
        step += 1
        if (step === crashAt) throw new Error("crash")
      }
      const target = fakeTarget({ crash })
      target.rows.set("c", { sku: "c", qty: 0, version: 1 })
      if (mode === "create") target.rows.delete("c")
      const { run, fake } = importRun(csv, { mode }, target)
      fake.hooks.beforeWrite = crash
      fake.hooks.afterWrite = crash
      const first = await run().catch(() => undefined)
      if (first === undefined) {
        fake.job.currentAttempt = 1
        expect((await run()).success, `crash at ${crashAt}`).toBe(true)
      }
      expect([...target.rows.values()].map((row) => [row.sku, row.version]).sort(), `crash at ${crashAt}`).toEqual(mode === "upsert" ? [["a", 1], ["c", 2], ["d", 1], ["e", 1]] : [["a", 1], ["c", 1], ["d", 1], ["e", 1]])
      expect(fake.checkpoint<BulkImportCheckpoint>()).toMatchObject(mode === "upsert" ? { created: 3, updated: 1, failed: 1 } : { created: 4, updated: 0, failed: 1 })
      if (step < crashAt) break
    }
  })

  it("checks the right before each batch and stops when it is gone", async () => {
    let batches = 0
    const { run, target } = importRun(csv, {}, fakeTarget({ allowed: () => (batches += 1) <= 2 }))
    expect(failureCode(await run())).toBe("BULK_AUTHORITY_DENIED")
    expect([...target.rows.keys()]).toEqual(["a", "c", "d"])
    expect(batches).toBe(3)
  })

  it("ends every batch it wrote in, whatever stops it, and an error there changes nothing", async () => {
    const ended = async (options: Partial<BulkImportOptions>, given = fakeTarget(), endBatch?: () => Promise<void>) => {
      const setup = importRun(csv, options, given)
      const written: number[] = []
      given.target.endBatch = async (session) => { expect(session).toBe("session"); written.push(given.log.length); await endBatch?.() }
      const outcome = await setup.run().catch((error: unknown) => (error as Error).message)
      return { written, outcome }
    }
    expect((await ended({})).written).toEqual([2, 4, 5])
    expect((await ended({ onError: "stop" })).written).toEqual([2])
    let writes = 0
    expect(await ended({}, fakeTarget({ crash: () => { writes += 1; if (writes === 3) throw new Error("crash") } }))).toEqual({ written: [2, 4], outcome: "crash" })
    let batches = 0
    expect((await ended({}, fakeTarget({ allowed: () => (batches += 1) <= 1 }))).written).toEqual([2])
    expect((await ended({}, fakeTarget({ allowed: () => false }))).written).toEqual([])
    const failing = await ended({}, fakeTarget(), async () => { throw new Error("bus") })
    expect(failing).toMatchObject({ written: [2, 4, 5], outcome: { success: true } })
    expect((await ended({}, fakeTarget(), () => { throw new Error("bus") })).outcome).toMatchObject({ success: true })
  })

  it("stops at a batch boundary when the job is no longer running, was retaken, or was claimed again", async () => {
    for (const change of [{ status: "cancelled" }, { currentAttempt: 2 }, { claimToken: "claim-2" }]) {
      const setup = importRun()
      setup.fake.hooks.afterWrite = () => { if (setup.target.log.length === 1) Object.assign(setup.fake.job, change) }
      expect(failureCode(await setup.run())).toBe("BULK_STOPPED")
      expect(setup.target.log).toEqual(["create:1", "create:2"])
    }
  })

  it("does not run without a live claim of this attempt, and stops on an aborted signal", async () => {
    for (const change of [{ fence: null }, { currentAttempt: 2 }]) {
      const setup = importRun()
      const context = setup.fake.context(setup.payload)
      Object.assign(setup.fake.job, change)
      await expect(setup.job.execute(context)).rejects.toThrow("no live claim")
    }
    const setup = importRun()
    const controller = new AbortController()
    setup.fake.hooks.afterWrite = () => { if (setup.target.log.length === 1) controller.abort(new Error("released")) }
    await expect(setup.job.execute(setup.fake.context(setup.payload, controller.signal))).rejects.toThrow("released")
    expect(setup.target.log).toEqual(["create:1"])
  })

  it("stops at the first refused row with onError stop, also after a restart", async () => {
    const { run, target } = importRun(csv, { onError: "stop" })
    expect(failureCode(await run())).toBe("BULK_ROW_FAILED")
    expect(failureCode(await run())).toBe("BULK_ROW_FAILED")
    expect(target.log).toEqual(["create:1", "create:2"])
  })

  it("refuses a changed or missing source before writing, and on resume", async () => {
    const changed = importRun()
    changed.objects.add("in", `${csv}f,1,,\n`)
    expect(failureCode(await changed.run())).toBe("BULK_SOURCE_CHANGED")
    changed.objects.entries.delete("in")
    expect(failureCode(await changed.run())).toBe("BULK_SOURCE_CHANGED")
    expect(changed.target.log).toEqual([])
  })

  it.each([
    ["sku,qty,nope\n", "BULK_COLUMNS"],
    ["sku,sku,qty\n", "BULK_COLUMNS"],
    ["sku\n", "BULK_COLUMNS"],
    ["", "BULK_COLUMNS"],
    ["sku,qty\na,1\nb\n", "BULK_MALFORMED"],
  ])("refuses %j before the first write", async (text, code) => {
    const { run, target } = importRun(text)
    expect(failureCode(await run())).toBe(code)
    expect(target.log).toEqual([])
  })

  it("enforces the row limit at exactly maxRows", async () => {
    expect((await importRun("sku,qty\na,1\nb,2\n", { maxRows: 2 }).run()).success).toBe(true)
    expect(failureCode(await importRun("sku,qty\na,1\nb,2\nc,3\n", { maxRows: 2 }).run())).toBe("BULK_TOO_MANY_ROWS")
  })

  it("reads NDJSON with the same column rules and removes the formula quote from CSV only when asked", async () => {
    const objects = memoryObjects()
    const fake = fakeJob()
    const run = async (text: string, extra: Partial<BulkImportPayload>) => {
      const target = fakeTarget()
      const job = createBulkImportJob({ definition: definitionOf(), objects: objects.store, target: target.target, ...fakeJob().stores })
      const result = await job.execute(fake.context({ moduleKey: "m", format: "csv", source: objects.add("in", text), ...extra }))
      return { result, rows: [...target.rows.keys()] }
    }
    expect((await run('{"sku":"\'=x","qty":1}\n', { format: "ndjson" })).rows).toEqual(["'=x"])
    expect(failureCode((await run('{"sku":"a","qty":1,"nope":1}\n', { format: "ndjson" })).result)).toBe("BULK_COLUMNS")
    expect((await run("sku;qty\n'=x;1\n", { delimiter: ";" })).rows).toEqual(["=x"])
    expect((await run("sku,qty\n'=x,1\n", { formulaGuard: false })).rows).toEqual(["'=x"])
  })

  it("decodes only a payload of its own entity", () => {
    const { job, payload } = importRun()
    expect(job.type).toBe("bulk.import.m")
    expect(job.decodePayload(payload)).toBe(payload)
    for (const bad of [null, { ...payload, moduleKey: "other" }, { ...payload, source: { key: "in", sha256: "no" } }, { ...payload, format: "xml" }, { ...payload, format: "ndjson", delimiter: "," }]) expect(() => job.decodePayload(bad)).toThrow()
  })

  it("validates without writing", async () => {
    const setup = importRun(csv, { mode: "upsert" })
    setup.target.rows.set("a", { sku: "a", version: 1 })
    const result = await validateBulkImport({ definition: setup.definition, objects: setup.objects.store, target: setup.target.target, session: "s", payload: setup.payload })
    expect(result).toEqual({ rows: 5, created: 3, updated: 1, failed: 1, errors: [{ row: 2, code: "VALIDATION_ERROR", column: "qty" }], errorsTruncated: false })
    expect(setup.target.log).toEqual([])
  })
})

describe("error report", () => {
  it("keeps at most maxErrors and stays within its size, counting the rest", () => {
    const checkpoint = emptyImportCheckpoint()
    for (let row = 1; row <= 3; row += 1) addRowError(checkpoint, { row, code: "X" }, 2)
    expect(checkpoint).toMatchObject({ failed: 3, errorsTruncated: true, errors: [[1, "X"], [2, "X"]] })
    expect(bulkErrorReport(checkpoint).trim().split("\n")).toHaveLength(3)
    const large = emptyImportCheckpoint()
    for (let row = 1; row <= 800; row += 1) addRowError(large, { row, code: "VALIDATION_ERROR", column: "c".repeat(100) }, 800)
    expect(large.errorsTruncated).toBe(true)
    expect(JSON.stringify(large).length).toBeLessThan(MAX_BULK_ERROR_BYTES + 512)
    expect(bulkErrorReport(emptyImportCheckpoint())).toBe("")
    expect(bulkRowMessage("SOMETHING")).toBe("The row was refused")
  })
})

function exportRun(count: number, options: { maxRows?: number; format?: "csv" | "ndjson"; allowed?: () => boolean } = {}) {
  const objects = memoryObjects()
  const fake = fakeJob()
  const asked: (string | null)[] = []
  const source: BulkPageSource<string> = {
    authorize: () => Promise.resolve(options.allowed?.() === false ? null : "s"),
    page(_session, _query, cursor) {
      asked.push(cursor)
      const from = Number(cursor ?? 0)
      const rows = Array.from({ length: Math.min(2, count - from) }, (_, index) => ({ sku: `=${from + index}`, qty: from + index, hidden: "h" }))
      return Promise.resolve({ rows, nextCursor: from + 2 < count ? String(from + 2) : null })
    },
  }
  const definition = defineBulk({ moduleKey: "m", entity }, { export: { fields: ["sku", "qty", "on"], maxRows: options.maxRows ?? 400, partRows: 3 } })
  const job = createBulkExportJob({ definition, objects: objects.store, source, now: () => new Date(0), ...fake.stores })
  const payload = { moduleKey: "m", format: options.format ?? "csv" as const, query: "", prefix: "out" }
  const files = () => [...objects.entries.keys()].filter((key) => key.includes("part-")).sort().map((key) => decode(objects.entries.get(key)!))
  return { objects, fake, job, payload, asked, files, run: () => job.execute(fake.context(payload)) }
}

describe("export job", () => {
  it("writes parts with one header, guarded formulas and only the declared fields, then a manifest", async () => {
    const setup = exportRun(9)
    expect(await setup.run()).toEqual({ success: true, data: { rows: 9, parts: 3, expiresAt: "1970-01-02T00:00:00.000Z" } })
    expect(setup.files().join("")).toBe(`sku,qty,on\r\n${Array.from({ length: 9 }, (_, index) => `'=${index},${index},\r\n`).join("")}`)
    const manifest = JSON.parse(decode(setup.objects.entries.get("out/manifest.json")!))
    expect(manifest).toMatchObject({ format: "csv", fields: ["sku", "qty", "on"], rows: 9, parts: [{ rows: 4 }, { rows: 4 }, { rows: 1 }] })
    expect(manifest.parts.map((part: { bytes: number }) => part.bytes)).toEqual(setup.files().map((file) => file.length))
  })

  it("writes NDJSON and an empty export as one header-only part", async () => {
    const setup = exportRun(2, { format: "ndjson" })
    await setup.run()
    expect(setup.files()).toEqual(['{"sku":"=0","qty":0}\n{"sku":"=1","qty":1}\n'])
    const empty = exportRun(0)
    await empty.run()
    expect(empty.files()).toEqual(["sku,qty,on\r\n"])
  })

  it("resumes from the saved cursor after a crash at every checkpoint", async () => {
    const expected = exportRun(9)
    await expected.run()
    for (const when of ["beforeWrite", "afterWrite"] as const) {
      for (let crashAt = 1; crashAt <= 3; crashAt += 1) {
        const setup = exportRun(9)
        let step = 0
        setup.fake.hooks[when] = () => { if ((step += 1) === crashAt) throw new Error("crash") }
        await setup.run().catch(() => undefined)
        expect((await setup.run()).success).toBe(true)
        expect(setup.files()).toEqual(expected.files())
      }
    }
  })

  it("accepts exactly maxRows and refuses more", async () => {
    expect((await exportRun(8, { maxRows: 8 }).run()).success).toBe(true)
    expect(failureCode(await exportRun(9, { maxRows: 8 }).run())).toBe("BULK_TOO_MANY_ROWS")
    expect(failureCode(await exportRun(10, { maxRows: 8 }).run())).toBe("BULK_TOO_MANY_ROWS")
  })

  it("stops when the right is gone or the job is cancelled", async () => {
    let calls = 0
    expect(failureCode(await exportRun(9, { allowed: () => (calls += 1) <= 1 }).run())).toBe("BULK_AUTHORITY_DENIED")
    const cancelled = exportRun(9)
    cancelled.fake.hooks.afterWrite = () => { cancelled.fake.job.status = "cancelled" as never }
    expect(failureCode(await cancelled.run())).toBe("BULK_STOPPED")
    expect(cancelled.files()).toHaveLength(1)
  })

  it("decodes only a payload of its own entity", () => {
    const { job, payload } = exportRun(1)
    expect(job.decodePayload(payload)).toBe(payload)
    for (const bad of [null, { ...payload, moduleKey: "x" }, { ...payload, query: 1 }, { ...payload, prefix: undefined }]) expect(() => job.decodePayload(bad)).toThrow()
  })
})
