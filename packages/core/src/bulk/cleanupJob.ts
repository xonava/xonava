import { resolveNumberSetting } from "../domain/settings"
import type { TraceContext } from "../telemetry/tracing"
import { JobIdempotencyConflictError, type JobDefinition, type JobExecutionScope, type JobRequester, type JobResult, type JobScope, type JobStore } from "../execution/types"
import type { ObjectStore } from "../object-store/objectStore"
import { deriveDurableExecutionAuthority, type DurableExecutionAuthorityV1 } from "../security/durableExecutionAuthority"
import { sha256Hex } from "../serialization/sha256"
import { MAX_BULK_PARTS, type BulkDefinition } from "./definition"
import { bulkExportJobType, bulkPartKey, type BulkExportCheckpoint } from "./exportJob"
import { bulkImportJobType } from "./importJob"
import type { BulkJobStores } from "./jobSupport"

const DEFAULT_MAX_ATTEMPTS = 20
const DEFAULT_JOB_TIMEOUT_MS = 60 * 60 * 1000

export interface BulkCleanupPayload {
  readonly moduleKey: string
  readonly of: "upload" | "export"
  /** The upload's object key, or the export's key prefix. */
  readonly prefix: string
  /** How many times this cleanup has put itself off. */
  readonly round: number
}

export interface BulkCleanupJobOptions {
  readonly definition: BulkDefinition
  readonly objects: ObjectStore
  readonly jobs: Pick<JobStore, "getByCorrelationId" | "enqueue">
  readonly progress: BulkJobStores["progress"]
  readonly scope?: JobScope
  readonly timeoutMs?: number
  readonly maxAttempts?: number
  readonly now?: () => Date
}

/** How long a cleanup waits for a job that still uses the files. */
export const BULK_CLEANUP_RECHECK_MS = 15 * 60 * 1000
const MAX_CLEANUP_DELAY_MS = 24 * 60 * 60 * 1000
const DELETE_CHUNK = 20

export function bulkCleanupJobType(moduleKey: string): string {
  return `bulk.cleanup.${moduleKey}`
}

/** What a job that uses these files carries as its correlation id, so that the cleanup finds it. */
export function bulkFilesCorrelation(prefix: string): string {
  return `bulk-files:${sha256Hex(new TextEncoder().encode(prefix))}`
}

export function bulkRequester(scope: JobExecutionScope, actorId: string): JobRequester {
  if (scope.kind === "tenant") return { scope: "tenant", tenantId: scope.tenantId, actorId }
  return scope.kind === "platform" ? { scope: "platform", actorId, capabilities: ["enqueue:platform"] } : { scope: "system" }
}

/** Enqueues one round of a cleanup. A round that is already stored is left as it is. */
export async function enqueueBulkCleanup(args: {
  readonly jobs: Pick<JobStore, "enqueue">
  readonly scope: JobExecutionScope
  readonly actorId: string
  readonly authority: DurableExecutionAuthorityV1
  readonly payload: BulkCleanupPayload
  readonly runAt: Date
  /** The trace of the request that made the files, continued by their removal. */
  readonly traceContext?: TraceContext
}): Promise<void> {
  const { payload } = args
  try {
    await args.jobs.enqueue({
      requester: bulkRequester(args.scope, args.actorId),
      job: { executionScope: args.scope, jobType: bulkCleanupJobType(payload.moduleKey), jobVersion: 1, payload: { ...payload }, runAt: args.runAt, idempotencyKey: `${bulkFilesCorrelation(payload.prefix)}:cleanup:${payload.round}`, ...(args.traceContext === undefined ? {} : { traceContext: args.traceContext }) },
      authority: args.authority,
    })
  } catch (error) {
    if (!(error instanceof JobIdempotencyConflictError)) throw error
  }
}

/**
 * Removes the files of one upload or one export. It puts itself off while a job that uses them is queued or running, or while an
 * export is still downloadable. Deleting a missing object is success, so a repeated run ends the same way.
 */
export function createBulkCleanupJob(options: BulkCleanupJobOptions): JobDefinition<BulkCleanupPayload> {
  const { definition, objects, jobs, progress } = options
  const moduleKey = definition.moduleKey
  const users = [bulkImportJobType(moduleKey), bulkExportJobType(moduleKey)]
  return {
    type: bulkCleanupJobType(moduleKey),
    version: 1,
    scope: options.scope ?? "tenant",
    maxAttempts: resolveNumberSetting("Bulk cleanup maxAttempts", { default: DEFAULT_MAX_ATTEMPTS, min: 1, max: 1_000 }, options.maxAttempts),
    retryDelayMs: 60_000,
    retryBackoffMultiplier: 2,
    timeoutMs: resolveNumberSetting("Bulk cleanup timeoutMs", { default: DEFAULT_JOB_TIMEOUT_MS, min: 1, max: 2_147_483_647 }, options.timeoutMs),
    decodePayload(input) {
      const payload = input as BulkCleanupPayload
      if (payload?.moduleKey !== moduleKey || (payload.of !== "upload" && payload.of !== "export") || typeof payload.prefix !== "string" || !payload.prefix.startsWith("bulk/") || !Number.isSafeInteger(payload.round)) {
        throw new TypeError("The bulk cleanup payload is not valid for this entity")
      }
      return payload
    },
    async execute(context): Promise<JobResult> {
      const payload = context.payload
      const now = options.now?.() ?? new Date()
      const actorId = context.authority.identity.actor.id
      const found = await jobs.getByCorrelationId({ correlationId: bulkFilesCorrelation(payload.prefix), requester: bulkRequester(context.executionScope, actorId) })
      let delay = 0
      for (const job of found) {
        if (!users.includes(job.jobType)) continue
        if (job.status === "pending" || job.status === "running" || job.status === "retrying") delay = Math.max(delay, BULK_CLEANUP_RECHECK_MS)
        else if (payload.of === "export" && job.status === "succeeded") {
          const expiresAt = ((await progress.read(job.id))?.checkpoint as BulkExportCheckpoint | undefined)?.expiresAt
          if (expiresAt !== undefined) delay = Math.max(delay, Date.parse(expiresAt) - now.getTime())
        }
      }
      if (delay > 0) {
        await enqueueBulkCleanup({
          jobs,
          scope: context.executionScope,
          actorId,
          authority: deriveDurableExecutionAuthority(context.authority.authority, { causation: { kind: "job", jobId: context.jobId }, definitionVersion: 1 }),
          payload: { ...payload, round: payload.round + 1 },
          runAt: new Date(now.getTime() + Math.min(delay, MAX_CLEANUP_DELAY_MS)),
        })
        return { success: true, data: { postponed: true } }
      }
      const keys = payload.of === "upload"
        ? [payload.prefix, `${payload.prefix}.json`]
        : [...Array.from({ length: MAX_BULK_PARTS }, (_, index) => bulkPartKey(payload.prefix, index + 1)), `${payload.prefix}/manifest.json`]
      for (let start = 0; start < keys.length; start += DELETE_CHUNK) {
        context.signal?.throwIfAborted()
        await Promise.all(keys.slice(start, start + DELETE_CHUNK).map((key) => objects.delete({ key, ...(context.signal ? { signal: context.signal } : {}) })))
      }
      return { success: true, data: { postponed: false } }
    },
  }
}
