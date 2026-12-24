import { describe, expect, it, vi } from "vitest"
import { createDurableExecutionAuthority, type DurableExecutionAuthorityV1 } from "../../security/durableExecutionAuthority"
import type { JobExecutionContext } from "../../execution"
import { testProvenance } from "../../execution/__tests__/authorityFixtures"
import { BULK_CLEANUP_RECHECK_MS, bulkFilesCorrelation, createBulkCleanupJob, enqueueBulkCleanup, type BulkCleanupPayload } from "../cleanupJob"
import { defineBulk, MAX_BULK_PARTS } from "../definition"
import { bulkPartKey } from "../exportJob"
import { memoryObjects } from "./fakes"

const definition = defineBulk({ moduleKey: "m", entity: { name: "e", primaryKey: "id", fields: { id: { type: "string" }, sku: { type: "string" } } } }, { export: { fields: ["sku"], maxRows: 10 } })
const scope = { kind: "tenant" as const, tenantId: "t1" }
const authority = createDurableExecutionAuthority({ from: { provenance: testProvenance(scope, "u1") }, causation: { kind: "operation", operationId: "op-1" }, basis: { kind: "system", reason: "bulk-file-cleanup" }, definitionVersion: 1 })
const context = (payload: BulkCleanupPayload, signal?: AbortSignal) => ({ jobId: "c1", executionScope: scope, payload, ...(signal ? { signal } : {}), authority: { authority, identity: { actor: { id: "u1" } } } }) as unknown as JobExecutionContext & { payload: BulkCleanupPayload }
const now = new Date("2026-01-01T00:00:00.000Z")

function setup(users: { type?: string; status: string; expiresAt?: number }[] = []) {
  const objects = memoryObjects()
  const enqueued: { job: { payload: BulkCleanupPayload; runAt: Date; idempotencyKey: string }; authority: DurableExecutionAuthorityV1 }[] = []
  const asked: string[] = []
  const job = createBulkCleanupJob({
    definition, objects: objects.store, now: () => now,
    jobs: {
      getByCorrelationId: ({ correlationId }) => { asked.push(correlationId); return Promise.resolve(users.map((user, index) => ({ id: `j${index}`, jobType: user.type ?? "bulk.export.m", status: user.status })) as never) },
      enqueue: (args) => { enqueued.push(args as never); return Promise.resolve({} as never) },
    },
    progress: { read: (id: string) => { const at = users[Number(id.slice(1))]!.expiresAt; return Promise.resolve(at === undefined ? null : { checkpoint: { expiresAt: new Date(now.getTime() + at).toISOString() } } as never) }, write: vi.fn() },
  })
  const files = () => [...objects.entries.keys()].sort()
  return { job, objects, enqueued, asked, files }
}
const exportPayload: BulkCleanupPayload = { moduleKey: "m", of: "export", prefix: "bulk/x/exports/e1", round: 0 }
const addExport = (objects: ReturnType<typeof memoryObjects>) => {
  for (const key of [bulkPartKey(exportPayload.prefix, 1), bulkPartKey(exportPayload.prefix, MAX_BULK_PARTS), `${exportPayload.prefix}/manifest.json`]) objects.add(key, "x")
}

describe("bulk cleanup", () => {
  it.each([[[]], [[{ status: "failed" }]], [[{ status: "cancelled", expiresAt: 5000 }]], [[{ status: "succeeded", expiresAt: -1 }]], [[{ status: "succeeded" }]], [[{ type: "other.job", status: "running" }]]])(
    "removes every part and the manifest when nothing uses them: %j", async (users) => {
      const { job, objects, files, enqueued, asked } = setup(users)
      addExport(objects)
      objects.add("bulk/x/exports/e2/part-00001", "kept")
      expect(await job.execute(context(exportPayload))).toEqual({ success: true, data: { postponed: false } })
      // A run that repeats after a crash finds nothing and succeeds.
      expect((await job.execute(context(exportPayload))).success).toBe(true)
      expect(files()).toEqual(["bulk/x/exports/e2/part-00001"])
      expect(enqueued).toEqual([])
      expect(asked[0]).toBe(bulkFilesCorrelation(exportPayload.prefix))
    })

  it("removes an upload and its descriptor", async () => {
    const { job, objects, files } = setup([{ type: "bulk.import.m", status: "dead" }])
    objects.add("bulk/x/uploads/u", "data")
    objects.add("bulk/x/uploads/u.json", "{}")
    await job.execute(context({ ...exportPayload, of: "upload", prefix: "bulk/x/uploads/u" }))
    expect(files()).toEqual([])
  })

  it.each([
    ["pending", undefined, BULK_CLEANUP_RECHECK_MS],
    ["running", undefined, BULK_CLEANUP_RECHECK_MS],
    ["retrying", undefined, BULK_CLEANUP_RECHECK_MS],
    ["succeeded", 5000, 5000],
    ["succeeded", 10 * 24 * 60 * 60 * 1000, 24 * 60 * 60 * 1000],
  ])("puts itself off while a job is %s (expiring in %s ms)", async (status, expiresAt, delay) => {
    const { job, objects, files, enqueued } = setup([{ status, ...(expiresAt === undefined ? {} : { expiresAt }) }])
    addExport(objects)
    expect(await job.execute(context({ ...exportPayload, round: 2 }))).toEqual({ success: true, data: { postponed: true } })
    expect(files()).toHaveLength(3)
    expect(enqueued).toHaveLength(1)
    expect(enqueued[0]!.job).toMatchObject({ payload: { ...exportPayload, round: 3 }, runAt: new Date(now.getTime() + delay), idempotencyKey: `${bulkFilesCorrelation(exportPayload.prefix)}:cleanup:3` })
    expect(enqueued[0]!.authority).toMatchObject({ basis: { kind: "system" }, causation: { kind: "job", jobId: "c1" } })
  })

  it("stops deleting when aborted", async () => {
    const { job, objects, files } = setup()
    addExport(objects)
    const controller = new AbortController()
    controller.abort(new Error("released"))
    await expect(job.execute(context(exportPayload, controller.signal))).rejects.toThrow("released")
    expect(files()).toHaveLength(3)
  })

  it("keeps a stored round and passes other enqueue failures on", async () => {
    const { JobIdempotencyConflictError } = await import("../../execution")
    const args = { scope, actorId: "u1", authority, payload: exportPayload, runAt: now }
    await expect(enqueueBulkCleanup({ ...args, jobs: { enqueue: () => Promise.reject(new JobIdempotencyConflictError("scope", "key")) } })).resolves.toBeUndefined()
    await expect(enqueueBulkCleanup({ ...args, jobs: { enqueue: () => Promise.reject(new Error("down")) } })).rejects.toThrow("down")
  })

  it("decodes only a payload of its own entity that names a bulk prefix", () => {
    const { job } = setup()
    expect(job.type).toBe("bulk.cleanup.m")
    expect(job.decodePayload(exportPayload)).toBe(exportPayload)
    for (const bad of [null, { ...exportPayload, moduleKey: "x" }, { ...exportPayload, of: "other" }, { ...exportPayload, prefix: "avatars/1" }, { ...exportPayload, prefix: 1 }, { ...exportPayload, round: 0.5 }]) expect(() => job.decodePayload(bad)).toThrow()
  })
})
