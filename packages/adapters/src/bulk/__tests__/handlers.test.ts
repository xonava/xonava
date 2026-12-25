import { beforeEach, describe, expect, expectTypeOf, it } from "vitest"
import { validateJsonSchema } from "@xonava/core/serialization"
import { createOperationClient } from "../../client/createOperationClient"
import { compileContractSchema, createBulkRouteContracts } from "../../openapi"
import { z } from "zod"
import { bulkApp, type AppOptions } from "../../../../testing/integration/shared/bulk.js"
import { sqliteDriver } from "./sqliteDriver"

beforeEach(async () => { await sqliteDriver.reset() })

const app = (options: AppOptions = {}) => bulkApp(sqliteDriver, options)
type App = ReturnType<typeof app>
const text = "sku,name,qty,owner\na,one,1,amy\nb,two,2,amy\nc,three,3,amy\n"
const body = async (response: Response | Promise<Response>) => {
  const done = await response
  return { status: done.status, ...(await done.json() as { error?: string; code?: string }) }
}
const put = (target: App, query: string, content = text, length: string | null = String(new TextEncoder().encode(content).length)) =>
  target.handlers.upload(new Request(`https://bulk.test/uploads?${query}`, { method: "POST", headers: length === null ? {} : { "content-length": length }, body: content }))
let starts = 0
const id = "018f0000-0000-7000-8000-000000000000"

async function imported(target: App, content = text) {
  const jobId = await target.start(await target.upload(content), `import-${(starts += 1)}`)
  await target.drain(jobId)
  return jobId
}
async function exported(target: App, request: Record<string, unknown> = { format: "csv" }, key = "export-1") {
  const response = await target.handlers.exportStart(target.post("/exports", request, { "idempotency-key": key }))
  expect(response.status).toBe(202)
  const { jobId } = await response.json() as { jobId: string }
  await target.drain(jobId)
  return jobId
}

describe("upload", () => {
  it("needs a length that matches the body and fits the limit", async () => {
    const target = app({ imports: { maxBytes: 100 } })
    expect(await body(put(target, "format=csv", text, null))).toMatchObject({ status: 400 })
    for (const length of ["-1", "1.5", "x"]) expect((await put(target, "format=csv", text, length)).status).toBe(400)
    expect(await body(put(target, "format=csv", text, "101"))).toMatchObject({ status: 400 })
    expect(await body(put(target, "format=csv", text, "3"))).toMatchObject({ status: 400 })
    expect(await body(put(target, "format=csv", text, "99"))).toMatchObject({ status: 400 })
    expect((await put(target, "format=csv", "sku\n".repeat(25), "100")).status).toBe(201)
  })

  it("refuses an unknown format or delimiter and remembers the file options", async () => {
    const target = app()
    expect((await put(target, "format=xml")).status).toBe(400)
    expect((await put(target, "")).status).toBe(400)
    expect((await put(target, "format=csv&delimiter=%22")).status).toBe(400)
    const response = await put(target, "format=csv&delimiter=%3B&formulaGuard=false", "sku;name;qty;owner\n'=a;one;1;amy\n")
    expect(response.status).toBe(201)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(response.headers.get("x-request-id")).toBeTruthy()
    const uploaded = await response.json() as { uploadId: string; sha256: string; size: number }
    expect(uploaded).toMatchObject({ size: 33, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) })
    await target.drain(await target.start(uploaded.uploadId))
    expect((await target.items()).map((item) => item.sku)).toEqual(["'=a"])
  })

  it("takes an NDJSON file", async () => {
    const target = app()
    await target.drain(await target.start(await target.upload('{"sku":"a","name":"one","qty":1,"owner":"amy"}\n', "ndjson")))
    expect((await target.items()).map((item) => item.sku)).toEqual(["a"])
  })
})

describe("who may ask", () => {
  it("checks CSRF on writes only", async () => {
    let calls = 0
    const target = app({ runtime: { scope: { scope: "tenant", csrfRequired: true }, adapterDeps: { ...app().runtime.adapterDeps, assertValidCsrf: () => { calls += 1; throw new Error("csrf") } } } })
    expect((await put(target, "format=csv")).status).toBeGreaterThanOrEqual(400)
    expect(calls).toBe(1)
    expect((await target.handlers.status(target.get(`/imports?jobId=${id}`))).status).toBe(404)
    expect(calls).toBe(1)
  })

  it("needs the module action of the operation", async () => {
    const deps = app().runtime.adapterDeps
    for (const [granted, refused, allowed] of [["export", "import", "export"], ["import", "export", "import"]] as const) {
      const target = app({ runtime: { adapterDeps: { ...deps, resolveModuleAuthorizationFacts: (args: { moduleKey: string; context: never }) => ({ ...deps.resolveModuleAuthorizationFacts!(args), enabledModuleActions: { [args.moduleKey]: ["read", "create", "update", granted] } }) } } })
      const status = (operation: "import" | "export") => operation === "import" ? target.handlers.status(target.get(`/imports?jobId=${id}`)) : target.handlers.exportStatus(target.get(`/exports?jobId=${id}`))
      expect((await status(refused)).status).toBe(403)
      expect((await status(allowed)).status).toBe(404)
    }
    const none = app({ runtime: { adapterDeps: { ...deps, resolveAbacBundle: () => Promise.resolve(null) } } })
    expect((await none.handlers.status(none.get(`/imports?jobId=${id}`))).status).toBe(403)
  })

  it("refuses a request with no session", async () => {
    const target = app()
    const normalization = { ...target.runtime.requestNormalization, resolveTrustedSession: () => Promise.resolve(null) }
    const anonymous = app({ runtime: { requestNormalization: normalization } })
    expect((await anonymous.handlers.status(anonymous.get(`/imports?jobId=${id}`))).status).toBe(401)
  })
})

describe("start and status", () => {
  it("needs a short Idempotency-Key and known ids", async () => {
    const target = app()
    const uploadId = await target.upload(text)
    expect(await body(target.handlers.start(target.post("/imports", { uploadId })))).toMatchObject({ status: 400 })
    expect(await body(target.handlers.start(target.post("/imports", { uploadId }, { "idempotency-key": "k".repeat(201) })))).toMatchObject({ status: 400 })
    expect((await target.handlers.start(target.post("/imports", { uploadId }, { "idempotency-key": "k".repeat(200) }))).status).toBe(202)
    expect((await target.handlers.start(target.post("/imports", { uploadId, more: 1 }, { "idempotency-key": "a" }))).status).toBe(400)
    expect(await body(target.handlers.start(target.post("/imports", { uploadId: id }, { "idempotency-key": "b" })))).toMatchObject({ status: 404 })
    for (const query of ["", "?jobId=1"]) expect(await body(target.handlers.status(target.get(`/imports${query}`)))).toMatchObject({ status: 400 })
    expect((await target.handlers.status(target.get(`/imports?jobId=${id}`))).status).toBe(404)
  })

  it("refuses a key reused for another file", async () => {
    const target = app()
    await target.start(await target.upload(text), "same")
    const response = await target.handlers.start(target.post("/imports", { uploadId: await target.upload(text) }, { "idempotency-key": "same" }))
    expect(await body(response)).toMatchObject({ status: 409 })
  })

  it("reports progress, the refused rows and only the code of a job error, and audits", async () => {
    const target = app({ onError: "stop" })
    const uploadId = await target.upload("sku,name,qty,owner\na,one,1,amy\nb,two,-2,amy\n")
    const jobId = await target.start(uploadId)
    expect(await body(target.handlers.status(target.get(`/imports?jobId=${jobId}`)))).toMatchObject({ status: "pending", rows: 0, created: 0, updated: 0, failed: 0 })
    await target.drain(jobId)
    const state = await (await target.handlers.status(target.get(`/imports?jobId=${jobId}`))).json()
    expect(state).toEqual({ jobId, status: expect.stringMatching(/failed|dead/), rows: 2, totalRows: 2, created: 1, updated: 0, failed: 1, error: "BULK_ROW_FAILED" })
    const report = await target.handlers.report(target.get(`/imports/report?jobId=${jobId}`))
    expect(report.headers.get("content-type")).toBe("application/x-ndjson")
    expect(report.headers.get("content-disposition")).toBe(`attachment; filename="import-${jobId}-errors.ndjson"`)
    expect(JSON.parse(await report.text())).toMatchObject({ row: 2, column: "qty", code: "VALIDATION_ERROR" })
    expect(target.audits.map((entry) => entry.action)).toContain("bulk_item.importStarted")
  })

  it("validates a file without writing", async () => {
    const target = app({ mode: "upsert", imports: { schema: z.object({ name: z.string().max(3) }) } })
    const uploadId = await target.upload("sku,name,qty,owner\na,one,1,amy\nb,three,2,amy\nc,two,-1,amy\nd,two,1,locked\n")
    const result = await (await target.handlers.validate(target.post("/imports/validate", { uploadId }))).json()
    expect(result).toMatchObject({ rows: 4, created: 1, updated: 0, failed: 3 })
    expect((result as { errors: unknown[] }).errors).toEqual([{ row: 2, code: "VALIDATION_ERROR", column: "name" }, { row: 3, code: "VALIDATION_ERROR", column: "qty" }, { row: 4, code: "FORBIDDEN" }])
    expect(await target.items()).toEqual([])
    const jobId = await target.start(uploadId)
    await target.drain(jobId)
    expect(await body(target.handlers.status(target.get(`/imports?jobId=${jobId}`)))).toMatchObject({ created: 1, failed: 3 })
  })

  it("validates and writes updates like the update route", async () => {
    await imported(app())
    const target = app({ mode: "update" })
    const uploadId = await target.upload("sku,name,qty,owner\na,uno,1,amy\nb,dos,-1,amy\nz,no,1,amy\nc,tres,1,locked\n,x,1,amy\n")
    const result = await (await target.handlers.validate(target.post("/imports/validate", { uploadId }))).json() as { updated: number; errors: { row: number; code: string }[] }
    expect(result.updated).toBe(1)
    expect(result.errors.map((error) => [error.row, error.code])).toEqual([[2, "VALIDATION_ERROR"], [3, "NOT_FOUND"], [4, "FORBIDDEN"], [5, "VALIDATION_ERROR"]])
    await target.drain(await target.start(uploadId, "update-1"))
    expect((await target.items()).map((item) => item.name)).toEqual(["uno", "two", "three"])
  })

  it("stops when the resolver answers with another principal", async () => {
    const { trustedSession } = await import("../../http/__tests__/canonicalRequest")
    for (const resolveSession of [
      () => Promise.resolve(null),
      (authority: { scope: never }) => Promise.resolve(trustedSession(authority.scope, "other")),
      () => Promise.resolve(trustedSession({ kind: "tenant", tenantId: "tenant-2" }, "actor-1")),
    ]) {
      await sqliteDriver.reset()
      const target = app({ stores: { resolveSession } })
      const jobId = await imported(target)
      expect(await body(target.handlers.status(target.get(`/imports?jobId=${jobId}`)))).toMatchObject({ error: "BULK_AUTHORITY_DENIED", created: 0 })
    }
  })
})

describe("cancel", () => {
  it("cancels once, audits once, and finds only jobs of its own operation", async () => {
    const target = app()
    const jobId = await target.start(await target.upload(text))
    expect((await target.handlers.exportCancel(target.post("/exports/cancel", { jobId }))).status).toBe(404)
    expect((await target.handlers.exportStatus(target.get(`/exports?jobId=${jobId}`))).status).toBe(404)
    const cancel = async () => (await target.handlers.cancel(target.post("/imports/cancel", { jobId }))).json()
    expect(await cancel()).toEqual({ jobId, cancelled: true })
    expect(await cancel()).toEqual({ jobId, cancelled: false })
    expect(target.audits.filter((entry) => entry.action === "bulk_item.importCancelled")).toHaveLength(1)
    expect((await target.handlers.cancel(target.post("/imports/cancel", { jobId: "x" }))).status).toBe(400)
    expect(await body(target.handlers.status(target.get(`/imports?jobId=${jobId}`)))).toMatchObject({ status: "cancelled", error: "BULK_CANCELLED" })
  })
})

describe("export", () => {
  it("lists parts when done and serves each with its digest", async () => {
    const target = app()
    await imported(target)
    const jobId = await exported(target)
    const state = await (await target.handlers.exportStatus(target.get(`/exports?jobId=${jobId}`))).json() as { rows: number; expiresAt: string; parts: { part: number; rows: number; bytes: number; sha256: string }[] }
    expect(state).toMatchObject({ status: "succeeded", rows: 3 })
    expect(Date.parse(state.expiresAt)).toBeGreaterThan(Date.now())
    expect(state.parts.map((part) => part.part)).toEqual([1, 2])
    const download = await target.handlers.exportDownload(target.get(`/exports/download?jobId=${jobId}&part=1`))
    expect(download.status).toBe(200)
    expect(Object.fromEntries(download.headers)).toMatchObject({
      "content-type": "text/csv; charset=utf-8", "content-length": String(state.parts[0]!.bytes), "x-content-sha256": state.parts[0]!.sha256,
      "content-disposition": `attachment; filename="bulk_item-${jobId}-1.csv"`, "x-content-type-options": "nosniff",
    })
    for (const part of ["0", "3", "1.5", "x", ""]) expect((await target.handlers.exportDownload(target.get(`/exports/download?jobId=${jobId}&part=${part}`))).status).toBe(404)
    expect(target.audits.map((entry) => entry.action)).toEqual(expect.arrayContaining(["bulk_item.exportStarted", "bulk_item.exportDownloaded"]))
  })

  it("serves NDJSON with its own type", async () => {
    const target = app()
    await imported(target)
    const jobId = await exported(target, { format: "ndjson" })
    const download = await target.handlers.exportDownload(target.get(`/exports/download?jobId=${jobId}&part=1`))
    expect(download.headers.get("content-type")).toBe("application/x-ndjson")
    expect(download.headers.get("content-disposition")).toContain(".ndjson")
    expect((await download.text()).split("\n")[0]).toContain('"sku"')
  })

  it("has no parts before it is done, and none after it expires", async () => {
    const target = app({ exports: { lifetimeMs: 1000 } })
    await imported(target)
    const started = await (await target.handlers.exportStart(target.post("/exports", { format: "csv" }, { "idempotency-key": "e" }))).json() as { jobId: string }
    expect(await (await target.handlers.exportStatus(target.get(`/exports?jobId=${started.jobId}`))).json()).toEqual({ jobId: started.jobId, status: "pending", rows: 0 })
    expect((await target.handlers.exportDownload(target.get(`/exports/download?jobId=${started.jobId}&part=1`))).status).toBe(404)
    await target.drain(started.jobId)
    const download = () => target.handlers.exportDownload(target.get(`/exports/download?jobId=${started.jobId}&part=1`))
    expect((await download()).status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 1100))
    expect(await body(download())).toMatchObject({ status: 404 })
    expect(await body(download())).toMatchObject({ status: 404 })
  })

  it("refuses list parameters an export sets itself and bad options", async () => {
    const target = app()
    for (const name of ["cursor", "before", "limit", "page", "pageSize", "fields", "include", "total", "consistency", "maxLagMs"]) {
      expect(await body(target.handlers.exportStart(target.post("/exports", { format: "csv", query: `${name}=1` }, { "idempotency-key": name })))).toMatchObject({ status: 400 })
    }
    for (const request of [{ format: "xml" }, { format: "csv", delimiter: ";;" }, { format: "csv", delimiter: "\n" }, { format: "csv", more: 1 }, { format: "csv", query: "sorting=nope" }]) {
      expect((await target.handlers.exportStart(target.post("/exports", request, { "idempotency-key": "x" }))).status).toBe(400)
    }
  })

  it("writes with the asked delimiter and no formula guard", async () => {
    const target = app()
    await imported(target, "sku,name,qty,owner\na,'=1,1,amy\n")
    const jobId = await exported(target, { format: "csv", delimiter: ";", formulaGuard: false })
    expect(await (await target.handlers.exportDownload(target.get(`/exports/download?jobId=${jobId}&part=1`))).text()).toContain("a;=1;1;")
  })

  it("offers only the declared sections", () => {
    const target = app()
    expect(Object.keys(target.bulk.handlers).sort()).toEqual(["cancel", "exportCancel", "exportDownload", "exportStart", "exportStatus", "report", "start", "status", "upload", "validate"])
    expect(() => app({ runtime: { cursorIntegrity: undefined } })).toThrow("cursorIntegrity")
  })
})

describe("the typed client over the handlers", () => {
  it("uploads, validates, imports, reports, exports, downloads and cancels through the route contracts, with the declared response shapes", async () => {
    await sqliteDriver.reset()
    const app = bulkApp(sqliteDriver)
    const contracts = createBulkRouteContracts({ basePath: "/bulk" })
    const names = Object.keys(contracts) as (keyof typeof contracts)[]
    const client = createOperationClient(contracts, {
      baseUrl: "https://bulk.test",
      fetch: async (input, init) => {
        // A real fetch declares the length of bytes and a Blob; a bare Request does not.
        const headers = new Headers(init.headers)
        if (init.body instanceof Uint8Array) headers.set("content-length", String(init.body.byteLength))
        if (init.body instanceof Blob) headers.set("content-length", String(init.body.size))
        const request = new Request(input as string, { ...init, headers })
        const name = names.find((key) => contracts[key].method === request.method && contracts[key].path === new URL(request.url).pathname)!
        const response = await app.handlers[name](request)
        const { node } = contracts[name].output
        if (node.kind === "object") {
          const schema = compileContractSchema(contracts[name].output, name) as never
          expect(validateJsonSchema(schema, await response.clone().json(), { resolve: () => undefined }), name).toEqual([])
        }
        return response
      },
    })
    const file = "sku,name,qty,owner\na,Ann,1,amy\nb,,2,amy\n"
    const uploaded = await client.upload({ query: { format: "csv" }, body: new Blob([file], { type: "text/csv" }) })
    if (!uploaded.ok) throw new Error(uploaded.error.code)
    expect(uploaded.data.size).toBe(file.length)
    const { uploadId } = uploaded.data
    const dry = await client.validate({ body: { uploadId } })
    if (!dry.ok) throw new Error(dry.error.code)
    expect(dry.data.errors).toHaveLength(1)
    const started = await client.start({ body: { uploadId } })
    if (!started.ok) throw new Error(started.error.code)
    const query = { jobId: started.data.jobId }
    await app.drain(query.jobId)
    const state = await client.status({ query })
    if (!state.ok) throw new Error(state.error.code)
    expect(state.data).toMatchObject({ created: 1, failed: 1 })
    const report = await client.report({ query })
    if (!report.ok) throw new Error(report.error.code)
    expect(JSON.parse(report.data.trim())).toMatchObject({ row: 2 })
    expect(report.responseHeaders["content-disposition"]).toContain("errors.ndjson")
    expect((await client.cancel({ body: query })).ok).toBe(true)
    const exported = await client.exportStart({ body: { format: "csv" } })
    if (!exported.ok) throw new Error(exported.error.code)
    await app.drain(exported.data.jobId)
    const parts = await client.exportStatus({ query: { jobId: exported.data.jobId } })
    if (!parts.ok) throw new Error(parts.error.code)
    expect(parts.data.parts).toHaveLength(1)
    const download = await client.exportDownload({ query: { jobId: exported.data.jobId, part: 1 } })
    if (!download.ok) throw new Error(download.error.code)
    const text = await new Response(download.data).text()
    expect(text).toContain("a,Ann,1")
    expect(download.responseHeaders["x-content-sha256"]).toBe(parts.data.parts![0]!.sha256)
    expect((await client.exportCancel({ body: { jobId: exported.data.jobId } })).ok).toBe(true)
    expectTypeOf<Parameters<typeof client.exportStart>[0]>().not.toBeAny()
    expectTypeOf<Parameters<typeof client.exportStart>[0]["body"]["format"]>().toEqualTypeOf<"csv" | "ndjson">()
    expectTypeOf(state.data).not.toBeAny()
    expectTypeOf(state.data).not.toBeUnknown()
    expectTypeOf(state.data.created).toEqualTypeOf<number>()
    expectTypeOf(report.data).toEqualTypeOf<string>()
    expectTypeOf(download.data).toEqualTypeOf<ReadableStream<Uint8Array>>()
    expectTypeOf(download.responseHeaders).toEqualTypeOf<{ "content-disposition": string; "x-content-sha256": string }>()
    expectTypeOf<Parameters<typeof client.upload>[0]["body"]>().toEqualTypeOf<Blob | ArrayBuffer | Uint8Array>()
  })

  it("answers a download without a part with 400 and every success with both request ids", async () => {
    const target = app()
    expect(await body(target.handlers.exportDownload(target.get(`/exports/download?jobId=${id}`)))).toMatchObject({ status: 400, code: "VALIDATION_ERROR" })
    const response = await put(target, "format=csv")
    expect(response.headers.get("x-correlation-id")).toBe(response.headers.get("x-request-id"))
  })
})

describe("live signals of an import", () => {
  it("one very large batch is sent in parts of at most 1000 messages, each row once", async () => {
    await sqliteDriver.reset()
    const sizes: number[] = []; const records = new Set<string>()
    const bus = { publish: async (_scope: string, messages: readonly { topic: string }[]) => { sizes.push(messages.length); for (const { topic } of messages) if (topic.startsWith("entity.record")) records.add(topic) }, subscribe: async () => async () => undefined }
    const world = app({ runtime: { live: { bus } }, batchSize: 500, maxRows: 1100 })
    const rows = Array.from({ length: 1005 }, (_, index) => `s${index},n,1,amy`)
    const { bulk } = world
    // `endBatch` is not called, as if one batch had every row.
    const written: import("@xonava/core/bulk").BulkRowTarget<import("..").BulkSession> = bulk.ports.target
    let session: import("..").BulkSession | null = null
    const target = { ...written, authorize: async (...args: Parameters<typeof written.authorize>) => (session ??= await written.authorize(...args)), endBatch: undefined as never }
    const { createBulkImportJob } = await import("@xonava/core/bulk")
    const job = createBulkImportJob({ definition: bulk.definition, objects: world.objects, target, jobs: sqliteDriver.jobs(), progress: sqliteDriver.progress() })
    expect((await world.drain(await world.start(await world.upload(`sku,name,qty,owner\n${rows.join("\n")}\n`)), [job])).status).toBe("succeeded")
    expect(sizes).toEqual([1000]); await written.endBatch!(session!)
    expect(sizes[1]).toBeGreaterThanOrEqual(6); expect(sizes[1]).toBeLessThanOrEqual(1000); expect(records.size).toBe(1005)
    await written.endBatch!(session!); expect(sizes).toHaveLength(2)
  }, 60_000)
})
