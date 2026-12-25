import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { z } from "zod"
import { createBulkImportJob, type BulkRowTarget } from "@xonava/core/bulk"
import { Predicate, bindAbacSecurityDigest, type PredicateNode } from "@xonava/core/domain"
import { defineEntity } from "@xonava/core/entity"
import { createJobRegistry, dispatchDueJobs, type JobDefinition, type JobProgressPort, type JobStore } from "@xonava/core/execution"
import type { LiveBus } from "@xonava/core/live"
import type { PersistenceProvider, VersionedEntityDescriptor } from "@xonava/core/persistence"
import { InMemoryObjectStore } from "../../../adapters/src/storage/inMemoryObjectStore.js"
import { createBulk, type BulkSession } from "../../../adapters/src/bulk/index.js"
import { CRUD, type CrudRuntime } from "../../../adapters/src/http/crud.js"
import { allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "../../../adapters/src/http/__tests__/canonicalRequest.js"
import { cursorIntegrity } from "../../../adapters/src/http/__tests__/publicReadFixture.js"

export type BulkItem = { id: string; tenantId: string; sku: string; name: string; qty: number; secret: string | null; owner: string; version: number }

export const bulkItemDescriptor: VersionedEntityDescriptor<BulkItem> = {
  name: "bulk_item", primaryKey: "id", tenantField: "tenantId", versionField: "version",
  fields: { id: { type: "string" }, tenantId: { type: "string" }, sku: { type: "string" }, name: { type: "string" }, qty: { type: "integer" }, secret: { type: "string", nullable: true }, owner: { type: "string" }, version: { type: "number" } },
}

export interface BulkDriver {
  /** A provider whose registry maps `bulk_item` to a table with a unique index on (tenant, sku). */
  provider(): PersistenceProvider
  idempotencyPort: NonNullable<CrudRuntime["adapterDeps"]["createIdempotencyPort"]>
  jobs(): JobStore
  progress(): JobProgressPort
  /** Empties the items, jobs, progress and idempotency receipts. */
  reset(): Promise<void>
}

const MODULE = "bulk.items"
const TENANT = "tenant-1"

/** Rows the caller may write and read: those not owned by "locked". */
async function itemBundle(moduleKey: string, options: { rows?: PredicateNode } = {}) {
  return bindAbacSecurityDigest({
    mode: "platform", moduleKey,
    policies: [{
      source: { policyId: "bulk-allow", scopeType: "platform_default" }, moduleKey, effect: "allow", priority: 1,
      payload: { actions: ["read", "create", "update", "delete", "manage", "import", "export"], capabilities: ["manage"], fieldAccess: { read: { id: "allow", tenantId: "allow", sku: "allow", name: "allow", qty: "allow", owner: "allow", version: "allow", secret: "mask" } }, conditions: { version: 2, systemScope: { logic: "AND", conditions: [] }, userFilters: { logic: "AND", conditions: [] } } },
      compiledConditions: options.rows ?? { kind: "literal", value: true },
    }],
    context: {}, defaultEffect: "deny",
    fieldCatalog: { owner: { key: "owner", type: "string", operators: ["equals"] }, secret: { key: "secret", type: "string", operators: ["equals"] } },
  } as never)
}

const moduleFacts = (args: { moduleKey: string }) => {
  const facts = allowAllModuleFacts(args)
  return { ...facts, enabledModuleActions: { [args.moduleKey]: ["manage", "import", "export", "read", "create", "update"] } }
}

export interface AppOptions {
  readonly mode?: "create" | "update" | "upsert"
  readonly onError?: "stop" | "continue"
  readonly batchSize?: number
  readonly maxRows?: number
  /** Answers each authorization of a job; false means the requester lost the right. */
  readonly allowed?: () => boolean
  /** The entity's audit declaration. */
  readonly audit?: Record<string, unknown>
  /** Replacements for the handler tests of the adapters package. */
  readonly runtime?: Record<string, unknown>
  readonly stores?: Record<string, unknown>
  readonly imports?: Record<string, unknown>
  readonly exports?: Record<string, unknown>
}

export function bulkApp(driver: BulkDriver, options: AppOptions = {}) {
  const audits: { action: string; values?: unknown }[] = []
  const entity = defineEntity<BulkItem, Partial<BulkItem>, Partial<BulkItem>>({
    moduleKey: MODULE, entity: bulkItemDescriptor, entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, cache: false,
    audit: options.audit ?? {},
    validation: {
      createBody: z.object({ sku: z.string().min(1).max(40), name: z.string().min(1).max(200), qty: z.number().int().min(0), secret: z.string().optional(), owner: z.string() }).strict(),
      updateBody: z.object({ sku: z.string().min(1).max(40), name: z.string().min(1).max(200), qty: z.number().int().min(0), secret: z.string().nullable(), owner: z.string() }).partial().strict(),
      idParams: z.object({ id: z.string() }),
    },
    filterableColumns: ["sku", "owner", "qty"], sortableColumns: ["sku", "id"], listDefaults: { sortColumn: "id" },
    pagination: { strategy: "cursor", uniqueFields: ["id"] },
  } as never)
  const session = { tenant: TENANT, actor: "actor-1" }
  const current = () => canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId: session.tenant }, session.actor), MODULE)
  const runtime: CrudRuntime = {
    adapterDeps: {
      assertValidCsrf: () => undefined,
      createIdempotencyPort: driver.idempotencyPort,
      resolveModuleAuthorizationFacts: moduleFacts,
      resolveAbacBundle: ({ moduleKey }) => itemBundle(moduleKey, { rows: Predicate.neq("owner", "locked") }),
    },
    // Read per request, so a test can act as another tenant or principal.
    requestNormalization: {
      ...canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId: session.tenant }, session.actor), MODULE),
      get routeBindings() { return current().routeBindings },
      resolveTrustedSession: (input: never) => current().resolveTrustedSession(input),
    },
    scope: { scope: "tenant" },
    createPersistence: () => driver.provider(),
    getCacheAdapter: () => Promise.reject(new Error("no cache")),
    auditSinkFactory: () => ({ write: (record) => { audits.push({ action: record.action }); return Promise.resolve() } }),
    cursorIntegrity,
    runtimeCapabilities: { deferredExecution: true, cache: false },
    ...options.runtime,
  }
  const objects = new InMemoryObjectStore()
  const stored: string[] = []
  const put = objects.put.bind(objects)
  objects.put = (input) => { stored.push(input.key); return put(input) }
  const mode = options.mode ?? "create"
  const bulk = createBulk(entity as never, runtime, {
    import: { mode, ...(mode === "create" ? {} : { key: "sku" }), fields: ["sku", "name", "qty", "secret", "owner"], optional: ["secret"], maxRows: options.maxRows ?? 1000, batchSize: options.batchSize ?? 2, onError: options.onError ?? "continue", ...options.imports },
    export: { fields: ["sku", "name", "qty", "secret", "owner"], maxRows: 400, partRows: 2, ...options.exports },
  }, {
    objects, jobs: driver.jobs(), progress: driver.progress(), pageSize: 2, 
    resolveSession: async (authority) => options.allowed?.() === false ? null : trustedSession(authority.scope, authority.provenance.actor.id),
    ...options.stores,
  })
  const crud = CRUD(entity as never, runtime)
  const handlers = bulk.handlers as Required<typeof bulk.handlers>

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => new Request(`https://bulk.test${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) })
  const get = (path: string) => new Request(`https://bulk.test${path}`)
  const json = async (response: Response | Promise<Response>): Promise<any> => (await response).json()

  const upload = async (text: string, format: "csv" | "ndjson" = "csv"): Promise<string> => {
    const bytes = new TextEncoder().encode(text)
    const response = await handlers.upload(new Request(`https://bulk.test/uploads?format=${format}`, { method: "POST", headers: { "content-length": String(bytes.length) }, body: bytes }))
    expect(response.status).toBe(201)
    return (await json(response)).uploadId
  }
  let starts = 0
  const start = async (uploadId: string, key = `start-${(starts += 1)}`): Promise<string> => {
    const response = await handlers.start(post("/imports", { uploadId }, { "idempotency-key": key }))
    expect(response.status).toBe(202)
    return (await json(response)).jobId
  }
  const run = async (definitions: readonly JobDefinition<any>[] = bulk.jobs, workerId = "worker-1") => {
    const registry = createJobRegistry()
    // Retries are due at once, so a test does not wait out the back-off.
    for (const definition of definitions) registry.register({ ...definition, retryDelayMs: 1, retryBackoffMultiplier: 1, maxAttempts: 500 })
    return dispatchDueJobs({ store: driver.jobs(), registry, workerId, leaseDurationMs: 30_000, claimLimit: 1, requester: { scope: "tenant", tenantId: session.tenant, actorId: "worker" } })
  }
  const jobOf = (id: string) => driver.jobs().getById({ id, requester: { scope: "tenant", tenantId: TENANT, actorId: "actor-1" } })
  /** Dispatches until the job is finished. */
  const drain = async (jobId: string, definitions?: readonly JobDefinition<any>[]) => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      await run(definitions)
      const job = await jobOf(jobId)
      if (job && !["pending", "running", "retrying"].includes(job.status)) return job
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    throw new Error(`the job did not finish: ${(await jobOf(jobId))?.lastError}`)
  }
  const status = (jobId: string) => json(handlers.status(get(`/imports?jobId=${jobId}`)))
  const items = async (): Promise<Omit<BulkItem, "id">[]> => {
    const { rows } = await driver.provider().repository(bulkItemDescriptor).findMany({ pagination: { kind: "offset", page: 1, pageSize: 100 } })
    return (rows as BulkItem[]).map(({ id: _id, ...row }) => row).sort((a, b) => `${a.tenantId}/${a.sku}`.localeCompare(`${b.tenantId}/${b.sku}`))
  }
  return { entity, runtime, stored, bulk, handlers, crud, objects, audits, session, post, get, json, upload, start, run, drain, jobOf, status, items }
}

const csv = (rows: readonly (readonly (string | number)[])[], header = "sku,name,qty,owner") => `${[header, ...rows.map((row) => row.join(","))].join("\n")}\n`
const sample = (count: number) => csv(Array.from({ length: count }, (_, index) => [`s${String(index + 1).padStart(2, "0")}`, `name ${index + 1}`, index, "amy"]))

export function defineBulkSuite(label: string, driver: BulkDriver): void {
  describe(`${label}: bulk import and export`, () => {
    beforeEach(async () => { await driver.reset() })
    afterEach(async () => { await driver.reset() })

    const httpRows = [
      { sku: "a", name: "Ann", qty: 1, owner: "amy" },
      { sku: "b", name: "", qty: 2, owner: "amy" },
      { sku: "c", name: "Locked", qty: 3, owner: "locked" },
      { sku: "a", name: "Again", qty: 4, owner: "amy" },
      { sku: "d", name: "Dee", qty: -1, owner: "amy" },
      { sku: "e", name: "Eve", qty: 5, owner: "bob", secret: "s-1" },
    ]

    it("keeps a durable audit in the writing transaction, and refuses it on a provider without transactions", async () => {
      const staged: string[] = []
      let outboxDown = false
      const app = bulkApp(driver, {
        audit: { auditGuarantee: "durable" },
        runtime: { outboxSinkFactory: () => ({ append: async (record: { payload: { action: string } }) => { if (outboxDown) throw new Error("outbox down"); staged.push(record.payload.action) } }) },
      })
      const create = (sku: string) => app.crud.create(app.post("/items", { sku, name: sku, qty: 1, owner: "amy" }, { "idempotency-key": `durable-${sku}` }))
      if (driver.provider().capabilities.interactiveTransactions !== true) {
        expect((await create("a")).status).toBe(500)
        expect(await app.items()).toEqual([])
        expect(staged).toEqual([])
        const optional = bulkApp(driver, { audit: { auditGuarantee: "durable", required: false, fallbackAuditGuarantee: "best-effort" }, runtime: { outboxSinkFactory: () => ({ append: async () => { throw new Error("no outbox without transactions") } }) } })
        expect((await optional.crud.create(optional.post("/items", { sku: "b", name: "b", qty: 1, owner: "amy" }, { "idempotency-key": "durable-fallback" }))).status).toBe(201)
        expect((await optional.items()).map((item) => item.sku)).toEqual(["b"])
        return
      }
      const created = await create("a")
      expect(created.status).toBe(201)
      const { id, version } = await app.json(created)
      const updated = await app.crud.update(new Request(`https://bulk.test/items/${id}`, { method: "PATCH", headers: { "content-type": "application/json", "if-match": String(version), "idempotency-key": "durable-update" }, body: JSON.stringify({ name: "renamed" }) }), { params: Promise.resolve({ id }) })
      expect(updated.status).toBe(200)
      const removed = await app.crud.delete(new Request(`https://bulk.test/items/${id}`, { method: "DELETE", headers: { "if-match": String((await app.json(updated)).version), "idempotency-key": "durable-delete" } }), { params: Promise.resolve({ id }) })
      expect(removed.ok).toBe(true)
      expect(staged).toEqual(["bulk_item.created", "bulk_item.updated", "bulk_item.deleted"])
      // A sink that cannot stage takes the business write down with it: both are one transaction.
      outboxDown = true
      expect((await create("b")).status).toBe(500)
      expect(await app.items()).toEqual([])
      outboxDown = false
      staged.length = 0
      const jobId = await app.start(await app.upload(sample(3)))
      expect((await app.drain(jobId)).status).toBe("succeeded")
      expect(await app.items()).toHaveLength(3)
      expect(staged.filter((action) => action === "bulk_item.created")).toHaveLength(3)
    })

    it("imports exactly what the create handler accepts, and refuses what it refuses with the same code", async () => {
      const app = bulkApp(driver)
      const expected: { row: number; code: string }[] = []
      for (const [index, body] of httpRows.entries()) {
        const response = await app.crud.create(app.post("/items", body, { "idempotency-key": `http-${index}` }))
        if (!response.ok) expected.push({ row: index + 1, code: (await app.json(response)).code })
      }
      const viaHttp = await app.items()
      const httpAudits = app.audits.map((entry) => entry.action)
      expect(expected.length).toBeGreaterThan(2)
      await driver.reset()
      app.audits.length = 0

      const uploadId = await app.upload(httpRows.map((row) => JSON.stringify(row)).join("\n"), "ndjson")
      const dry = await app.json(app.handlers.validate(app.post("/imports/validate", { uploadId })))
      expect(await app.items()).toEqual([])
      // A dry run cannot see the collision of two rows of the file.
      expect(dry.errors.map((error: { row: number; code: string }) => [error.row, error.code])).toEqual(expected.filter((error) => error.row !== 4).map((error) => [error.row, error.code]))

      const jobId = await app.start(uploadId)
      expect((await app.drain(jobId)).status).toBe("succeeded")
      expect(await app.items()).toEqual(viaHttp)
      expect(app.audits.map((entry) => entry.action).filter((action) => !action.includes("Started"))).toEqual(httpAudits)
      const state = await app.status(jobId)
      expect(state).toMatchObject({ created: viaHttp.length, updated: 0, failed: expected.length })
      const report = (await (await app.handlers.report(app.get(`/imports/report?jobId=${jobId}`))).text()).trim().split("\n").map((line) => JSON.parse(line))
      expect(report.map((line) => [line.row, line.code])).toEqual(expected.map((error) => [error.row, error.code]))
      expect(JSON.stringify(report)).not.toContain("Locked")
    })

    it("updates and upserts like the update handler, and cannot reach a row outside the caller's policy", async () => {
      const app = bulkApp(driver, { mode: "upsert" })
      const provider = driver.provider()
      await provider.repository(bulkItemDescriptor).insert({ id: "00000000-0000-7000-8000-000000000001", tenantId: TENANT, sku: "a", name: "Old", qty: 1, secret: null, owner: "amy", version: 1 } as never)
      await provider.repository(bulkItemDescriptor).insert({ id: "00000000-0000-7000-8000-000000000002", tenantId: TENANT, sku: "l", name: "Old", qty: 1, secret: null, owner: "locked", version: 1 } as never)
      await provider.repository(bulkItemDescriptor).insert({ id: "00000000-0000-7000-8000-000000000003", tenantId: "tenant-2", sku: "z", name: "Other", qty: 1, secret: null, owner: "amy", version: 1 } as never)
      const jobId = await app.start(await app.upload(csv([["a", "New", 2, "amy"], ["l", "Stolen", 2, "amy"], ["z", "Mine", 3, "amy"]])))
      expect((await app.drain(jobId)).status).toBe("succeeded")
      expect((await app.items()).map((row) => [row.tenantId, row.sku, row.name, row.version])).toEqual([
        ["tenant-1", "a", "New", 2], ["tenant-1", "l", "Old", 1], ["tenant-1", "z", "Mine", 1], ["tenant-2", "z", "Other", 1],
      ])
      expect(await app.status(jobId)).toMatchObject({ created: 1, updated: 1, failed: 1 })
    })

    it("in update mode reports a key that matches nothing", async () => {
      const app = bulkApp(driver, { mode: "update" })
      const jobId = await app.start(await app.upload(csv([["nope", "x", 1, "amy"]])))
      await app.drain(jobId)
      expect(await app.status(jobId)).toMatchObject({ created: 0, updated: 0, failed: 1 })
    })

    it.each(["create", "upsert"] as const)("after a crash at every step of a %s import, resumes to exactly the expected rows", async (mode) => {
      const app = bulkApp(driver, { mode })
      const rows = sample(3)
      // Each run crashes once, at a later step each time: before or after a checkpoint write, or after a row committed.
      let step = 0
      for (let crashAt = 1; ; crashAt += 1) {
        await driver.reset()
        if (mode === "upsert") await driver.provider().repository(bulkItemDescriptor).insert({ id: "00000000-0000-7000-8000-000000000001", tenantId: TENANT, sku: "s02", name: "Old", qty: 9, secret: null, owner: "amy", version: 1 } as never)
        step = 0
        const crash = () => { step += 1; if (step === crashAt) throw new Error("crash") }
        const progress: JobProgressPort = {
          read: (id) => driver.progress().read(id),
          async write(fence, sequence, value) { crash(); const written = await driver.progress().write(fence, sequence, value); crash(); return written },
        }
        const target: BulkRowTarget<BulkSession> = { ...app.bulk.ports.target, async write(...args) { const result = await app.bulk.ports.target.write(...args); crash(); return result } }
        const job = createBulkImportJob({ definition: app.bulk.definition, objects: app.objects, target, jobs: driver.jobs(), progress })
        const jobId = await app.start(await app.upload(rows), `crash-${crashAt}`)
        const done = await app.drain(jobId, [job])
        expect(done.status, `crash at step ${crashAt}: ${done.lastError}`).toBe("succeeded")
        const items = await app.items()
        expect(items.map((row) => [row.sku, row.name, row.version]), `crash at step ${crashAt}`).toEqual([["s01", "name 1", 1], ["s02", "name 2", mode === "upsert" ? 2 : 1], ["s03", "name 3", 1]])
        expect(await app.status(jobId), `crash at step ${crashAt}`).toMatchObject(mode === "upsert" ? { rows: 3, created: 2, updated: 1, failed: 0 } : { rows: 3, created: 3, updated: 0, failed: 0 })
        if (step < crashAt) break
      }
      expect(step).toBeGreaterThan(8)
    }, 180_000)

    it("stops at the next batch when the requester loses the right midway", async () => {
      let authorizations = 0
      const app = bulkApp(driver, { allowed: () => (authorizations += 1) <= 2 })
      const jobId = await app.start(await app.upload(sample(7)))
      const done = await app.drain(jobId)
      expect(done.status).not.toBe("succeeded")
      expect((await app.items()).map((row) => row.sku)).toEqual(["s01", "s02", "s03", "s04"])
      expect(await app.status(jobId)).toMatchObject({ rows: 4, error: "BULK_AUTHORITY_DENIED" })
    })

    it("tells live clients once for each batch, naming the rows it committed, also when the bus fails", async () => {
      const published: string[][] = []
      const bus: LiveBus = { publish: (_scope, messages) => { published.push(messages.map(({ topic }) => topic)); return published.length === 2 ? Promise.reject(new Error("bus down")) : Promise.resolve() }, subscribe: () => Promise.reject(new Error("unused")) }
      const app = bulkApp(driver, { runtime: { live: { bus } } })
      const jobId = await app.start(await app.upload(csv([["a", "A", 1, "amy"], ["b", "B", 1, "amy"], ["c", "C", -1, "amy"], ["d", "D", 1, "amy"], ["e", "E", -1, "amy"]])))
      expect(published).toEqual([])
      expect((await app.drain(jobId)).status).toBe("succeeded")
      const { rows } = await driver.provider().repository(bulkItemDescriptor).findMany({ pagination: { kind: "offset", page: 1, pageSize: 10 } })
      const topicOf = (sku: string) => `entity.record?entity=bulk.items%3Abulk_item&id=${(rows as BulkItem[]).find((row) => row.sku === sku)!.id}`
      const list = "entity.list?entity=bulk.items%3Abulk_item"
      // The last batch wrote nothing, so it says nothing.
      expect(published).toEqual([[list, topicOf("a"), topicOf("b")], [list, topicOf("d")]])
    })

    it("stops at the first refused row with onError stop", async () => {
      const app = bulkApp(driver, { onError: "stop" })
      const jobId = await app.start(await app.upload(csv([["a", "A", 1, "amy"], ["b", "B", -1, "amy"], ["c", "C", 1, "amy"]])))
      expect((await app.drain(jobId)).status).not.toBe("succeeded")
      expect((await app.items()).map((row) => row.sku)).toEqual(["a"])
      expect(await app.status(jobId)).toMatchObject({ rows: 2, failed: 1, error: "BULK_ROW_FAILED" })
    })

    it("stops when cancelled during a run, and a second worker cannot run the same job", async () => {
      const app = bulkApp(driver)
      let jobId = ""
      let second: unknown
      let writes = 0
      const target: BulkRowTarget<BulkSession> = {
        ...app.bulk.ports.target,
        async write(...args) {
          const result = await app.bulk.ports.target.write(...args)
          writes += 1
          if (writes === 1) second = await app.run(app.bulk.jobs, "worker-2")
          if (writes === 3) expect((await app.json(app.handlers.cancel(app.post("/imports/cancel", { jobId })))).cancelled).toBe(true)
          return result
        },
      }
      const job = createBulkImportJob({ definition: app.bulk.definition, objects: app.objects, target, jobs: driver.jobs(), progress: driver.progress() })
      jobId = await app.start(await app.upload(sample(7)))
      await app.run([job])
      expect((await app.jobOf(jobId))!.status).toBe("cancelled")
      expect(second).toMatchObject({ claimed: 0 })
      // The batch in hand may finish; the next one is not started.
      expect((await app.items()).length).toBeGreaterThanOrEqual(3)
      expect((await app.items()).length).toBeLessThanOrEqual(4)
    })

    it("a job cancelled before it starts writes nothing", async () => {
      const app = bulkApp(driver)
      const jobId = await app.start(await app.upload(sample(2)))
      await app.handlers.cancel(app.post("/imports/cancel", { jobId }))
      await app.run()
      expect(await app.items()).toEqual([])
    })

    it("starts one job for one Idempotency-Key", async () => {
      const app = bulkApp(driver)
      const uploadId = await app.upload(sample(2))
      const [first, second] = await Promise.all([app.start(uploadId, "same"), app.start(uploadId, "same")])
      expect(first).toBe(second)
    })

    it("refuses a source file that changed after upload, and writes nothing", async () => {
      const app = bulkApp(driver)
      const jobId = await app.start(await app.upload(sample(2)))
      const payload = JSON.parse((await app.jobOf(jobId))!.payload)
      const changed = new TextEncoder().encode(sample(3))
      await app.objects.put({ key: payload.source.key, body: changed, contentLength: changed.length })
      expect((await app.drain(jobId)).status).not.toBe("succeeded")
      expect(await app.items()).toEqual([])
      expect(await app.status(jobId)).toMatchObject({ error: "BULK_SOURCE_CHANGED" })
    })

    it("refuses bad columns and too many rows before the first write", async () => {
      const app = bulkApp(driver, { maxRows: 2 })
      for (const [text, code] of [[sample(3), "BULK_TOO_MANY_ROWS"], [csv([["a", "A", 1, "amy"]], "sku,name,qty,nope"), "BULK_COLUMNS"], [csv([["a", "A", 1, "amy"]], "sku,sku,qty,owner"), "BULK_COLUMNS"], [csv([["a", "A"]], "sku,name"), "BULK_COLUMNS"], [`${sample(1)}a,b\n`, "BULK_MALFORMED"]] as const) {
        const jobId = await app.start(await app.upload(text))
        await app.drain(jobId)
        expect(await app.status(jobId)).toMatchObject({ error: code, created: 0 })
      }
      expect(await app.items()).toEqual([])
    })

    it("hides uploads, jobs, reports and export files from another tenant and another principal", async () => {
      const app = bulkApp(driver)
      const uploadId = await app.upload(sample(2))
      const jobId = await app.start(uploadId)
      await app.drain(jobId)
      const exportId = (await app.json(app.handlers.exportStart(app.post("/exports", { format: "csv" }, { "idempotency-key": "x" })))).jobId
      await app.drain(exportId)
      for (const [tenant, actor] of [["tenant-2", "actor-1"], [TENANT, "actor-2"]] as const) {
        Object.assign(app.session, { tenant, actor })
        expect((await app.handlers.start(app.post("/imports", { uploadId }, { "idempotency-key": "y" }))).status).toBe(404)
        expect((await app.handlers.validate(app.post("/imports/validate", { uploadId }))).status).toBe(404)
        expect((await app.handlers.status(app.get(`/imports?jobId=${jobId}`))).status).toBe(404)
        expect((await app.handlers.report(app.get(`/imports/report?jobId=${jobId}`))).status).toBe(404)
        expect((await app.handlers.cancel(app.post("/imports/cancel", { jobId }))).status).toBe(404)
        expect((await app.handlers.exportStatus(app.get(`/exports?jobId=${exportId}`))).status).toBe(404)
        expect((await app.handlers.exportDownload(app.get(`/exports/download?jobId=${exportId}&part=1`))).status).toBe(404)
      }
    })

    it("exports the rows, masking and filters of the list handler, and the file imports back", async () => {
      const app = bulkApp(driver)
      const repository = driver.provider().repository(bulkItemDescriptor)
      const seed = [["a", "=1+1", 1, "amy", "hidden-1"], ["b", "B,\"q\"", 2, "bob", null], ["c", "C", 3, "locked", null], ["d", "line\nbreak", 4, "amy", null], ["e", "@x", 5, "amy", null]] as const
      for (const [index, [sku, name, qty, owner, secret]] of seed.entries()) await repository.insert({ id: `00000000-0000-7000-8000-00000000000${index + 1}`, tenantId: TENANT, sku, name, qty, owner, secret, version: 1 } as never)
      await repository.insert({ id: "00000000-0000-7000-8000-000000000009", tenantId: "tenant-2", sku: "z", name: "Other", qty: 1, secret: null, owner: "amy", version: 1 } as never)

      const query = `filters=${encodeURIComponent(JSON.stringify({ logic: "AND", conditions: [{ field: "qty", operator: "gt", value: 1 }] }))}&sorting=${encodeURIComponent(JSON.stringify([{ id: "sku", desc: true }, { id: "id", desc: false }]))}`
      const listed: Record<string, unknown>[] = []
      let cursor: string | undefined
      do {
        const page = await app.json(app.crud.list(app.get(`/items?limit=2&${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)))
        expect(page.error, JSON.stringify(page)).toBeUndefined()
        listed.push(...page.rows)
        cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : undefined
      } while (cursor)
      expect(listed.map((row) => row.sku)).toEqual(["e", "d", "b"])

      const download = async (format: "ndjson" | "csv", filtered: boolean) => {
        const started = await app.handlers.exportStart(app.post("/exports", { format, ...(filtered ? { query } : {}) }, { "idempotency-key": `${format}-${filtered}` }))
        expect(started.status).toBe(202)
        const jobId = (await app.json(started)).jobId
        const done = await app.drain(jobId)
        expect(done.status, String(done.lastError)).toBe("succeeded")
        const state = await app.json(app.handlers.exportStatus(app.get(`/exports?jobId=${jobId}`)))
        let text = ""
        for (const part of state.parts) text += await (await app.handlers.exportDownload(app.get(`/exports/download?jobId=${jobId}&part=${part.part}`))).text()
        return { state, text }
      }
      const ndjson = await download("ndjson", true)
      const fields = ["sku", "name", "qty", "secret", "owner"]
      expect(ndjson.text.trim().split("\n").map((line) => JSON.parse(line))).toEqual(listed.map((row) => Object.fromEntries(fields.filter((field) => Object.hasOwn(row, field)).map((field) => [field, row[field]]))))
      expect(ndjson.text).not.toContain("hidden-1")
      expect(ndjson.state.parts.length).toBe(2)

      const all = await download("csv", false)
      expect(all.text).not.toContain("hidden-1")
      expect(all.text).not.toContain("Locked")
      expect(all.text).toContain("'=1+1")
      expect(all.text).toContain("'@x")
      const before = (await app.items()).filter((row) => row.tenantId === TENANT && row.owner !== "locked").map(({ sku, name }) => [sku, name])
      await driver.reset()
      const uploadId = await app.upload(all.text)
      // The secret column holds the mask, not the value; an import writes what the file says.
      const jobId = await app.start(uploadId)
      await app.drain(jobId)
      expect((await app.items()).map(({ sku, name }) => [sku, name])).toEqual(before)
    })

    it("refuses an export with a filter the list refuses, and paging parameters", async () => {
      const app = bulkApp(driver)
      for (const query of [`filters=${encodeURIComponent(JSON.stringify({ logic: "AND", conditions: [{ field: "secret", operator: "eq", value: "x" }] }))}`, "page=2", "limit=5"]) {
        const response = await app.handlers.exportStart(app.post("/exports", { format: "csv", query }, { "idempotency-key": "bad" }))
        expect(response.status).toBe(400)
      }
    })

    const keys = async (app: ReturnType<typeof bulkApp>, prefix: string) => Promise.all(app.stored.filter((key) => key.includes(prefix)).map(async (key) => ((await app.objects.head({ key })) ? key : null))).then((found) => found.filter(Boolean))

    it("removes an upload nobody imports, and keeps one that a queued job uses", async () => {
      const unused = bulkApp(driver, { imports: { uploadLifetimeMs: 1 } })
      await unused.upload(sample(2))
      await new Promise((resolve) => setTimeout(resolve, 20))
      await unused.run()
      expect(await keys(unused, "/uploads/")).toEqual([])
      await driver.reset()
      const used = bulkApp(driver, { imports: { uploadLifetimeMs: 1 } })
      const jobId = await used.start(await used.upload(sample(2)))
      await new Promise((resolve) => setTimeout(resolve, 20))
      // The dispatcher has no import handler here, so the import stays queued while the cleanup runs.
      for (let pass = 0; pass < 4; pass += 1) {
        await used.run(used.bulk.jobs.filter((job) => job.type.startsWith("bulk.cleanup")))
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      expect(["pending", "retrying"]).toContain((await used.jobOf(jobId))!.status)
      expect(await keys(used, "/uploads/")).toHaveLength(2)
    })

    it("leaves no file of a finished or a cancelled export once its lifetime is over", async () => {
      const app = bulkApp(driver, { exports: { lifetimeMs: 1 }, stores: { timeoutMs: 1500 } })
      await app.drain(await app.start(await app.upload(sample(3))))
      const start = async (key: string): Promise<string> => (await app.json(app.handlers.exportStart(app.post("/exports", { format: "csv" }, { "idempotency-key": key })))).jobId
      const finished = await start("finished")
      expect((await app.drain(finished)).status).toBe("succeeded")
      const cancelled = await start("cancelled")
      await app.handlers.exportCancel(app.post("/exports/cancel", { jobId: cancelled }))
      expect(await keys(app, "/exports/")).not.toEqual([])
      await new Promise((resolve) => setTimeout(resolve, 1600))
      for (let pass = 0; pass < 6; pass += 1) await app.run()
      expect(await keys(app, "/exports/")).toEqual([])
    })

    it("removes the data of a finished import at once, and still answers a repeated start with the same job", async () => {
      const app = bulkApp(driver)
      const uploadId = await app.upload(sample(3))
      const jobId = await app.start(uploadId, "once")
      expect((await app.drain(jobId)).status).toBe("succeeded")
      expect(await keys(app, "/uploads/")).toEqual([expect.stringMatching(/\.json$/)])
      expect(await app.start(uploadId, "once")).toBe(jobId)
    })

    it("clears a field with NDJSON null, which an empty CSV cell does not", async () => {
      const seed = bulkApp(driver)
      await seed.drain(await seed.start(await seed.upload("sku,name,qty,owner,secret\na,one,1,amy,hidden\n"), "seed"))
      const app = bulkApp(driver, { mode: "update" })
      await app.drain(await app.start(await app.upload("sku,name,qty,owner,secret\na,two,1,amy,\n"), "csv"))
      expect(await app.items()).toMatchObject([{ name: "two", secret: "hidden" }])
      await app.drain(await app.start(await app.upload('{"sku":"a","name":"two","qty":1,"owner":"amy","secret":null}\n', "ndjson"), "ndjson"))
      expect(await app.items()).toMatchObject([{ secret: null }])
    })

    it("fails the start rather than keep a file it cannot schedule for removal", async () => {
      const broken = (kind: "upload" | "export") => {
        const jobs = driver.jobs()
        return new Proxy(jobs, { get: (target, property) => property === "enqueue"
          ? (args: Parameters<JobStore["enqueue"]>[0]) => args.job.jobType.startsWith("bulk.cleanup") && (args.job.payload as { of: string }).of === kind ? Promise.reject(new Error("queue down")) : target.enqueue(args)
          : (Reflect.get(target, property) as (...input: unknown[]) => unknown).bind(target) })
      }
      const upload = bulkApp(driver, { stores: { jobs: broken("upload") } })
      const response = await upload.handlers.upload(new Request("https://bulk.test/uploads?format=csv", { method: "POST", headers: { "content-length": "4" }, body: "sku\n" }))
      expect(response.status).toBe(500)
      expect(upload.stored).toEqual([])
      const app = bulkApp(driver, { stores: { jobs: broken("export") } })
      expect((await app.handlers.exportStart(app.post("/exports", { format: "csv" }, { "idempotency-key": "e" }))).status).toBe(500)
      expect(await app.run()).toMatchObject({ claimed: 0 })
    })

    it("cannot write an entity that requires approval, even through a definition made before it was protected", async () => {
      const app = bulkApp(driver)
      const jobId = await app.start(await app.upload(sample(3)))
      // The same table is now declared approval-only. The registry is for the life of the process, so this test is last.
      defineEntity({ moduleKey: "bulk.approved", entity: bulkItemDescriptor, entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, cache: false, audit: false, approval: "required", routes: { create: false, update: false, delete: false } } as never)
      expect(() => bulkApp(driver)).toThrow("requires approval")
      await app.drain(jobId)
      expect(await app.items()).toEqual([])
      expect(await app.status(jobId)).toMatchObject({ created: 0, failed: 3 })
      const report = await (await app.handlers.report(app.get(`/imports/report?jobId=${jobId}`))).text()
      expect(report).toContain("FORBIDDEN")
    })
  })
}
