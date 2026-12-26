import { resolveNumberSetting } from "../domain/settings"
import type { JobDefinition, JobResult, JobScope } from "../execution/types"
import type { ObjectStore } from "../object-store/objectStore"
import type { BulkDefinition } from "./definition"
import { failed, openBulkClaim, toJobResult, type BulkJobStores } from "./jobSupport"
import type { BulkRowPlan, BulkRowResult, BulkRowTarget } from "./targets"
import { addRowError, emptyImportCheckpoint, type BulkImportCheckpoint, type BulkImportCounts } from "./report"
import { assertBulkFileOptions, BulkSourceChangedError, objectChunks, pinned, readBulkRows, type BulkFileOptions, type BulkObjectReference } from "./rows"

const DEFAULT_MAX_ATTEMPTS = 5
const DEFAULT_JOB_TIMEOUT_MS = 60 * 60 * 1000

export interface BulkImportPayload extends BulkFileOptions {
  readonly moduleKey: string
  readonly source: BulkObjectReference & { readonly sha256: string }
}

export interface BulkImportJobOptions<TSession> extends BulkJobStores {
  readonly definition: BulkDefinition
  readonly objects: ObjectStore
  readonly target: BulkRowTarget<TSession>
  readonly scope?: JobScope
  readonly timeoutMs?: number
  readonly maxAttempts?: number
}

export function bulkImportJobType(moduleKey: string): string {
  return `bulk.import.${moduleKey}`
}

function decodeImportPayload(moduleKey: string, input: unknown): BulkImportPayload {
  const payload = input as BulkImportPayload
  if (payload?.moduleKey !== moduleKey || typeof payload.source?.key !== "string" || !/^[0-9a-f]{64}$/.test(payload.source.sha256)) throw new TypeError("The bulk import payload is not valid for this entity")
  assertBulkFileOptions(payload)
  return payload
}

const counts = (checkpoint: BulkImportCheckpoint): Record<string, unknown> => ({ rows: checkpoint.row, created: checkpoint.created, updated: checkpoint.updated, failed: checkpoint.failed })

/**
 * An import as an ordinary job. The file is first read whole (hash, structure, columns, row limit), so a file that is refused
 * writes nothing. Rows are then written one at a time through the target, each with its own receipt, and the checkpoint follows
 * each row. A retry replays at most the last row, which its receipt answers without writing again.
 */
export function createBulkImportJob<TSession>(options: BulkImportJobOptions<TSession>): JobDefinition<BulkImportPayload> {
  const { definition, objects, target } = options
  const rules = definition.import
  if (!rules) throw new TypeError(`Import is not enabled for ${definition.moduleKey}`)
  return {
    type: bulkImportJobType(definition.moduleKey),
    version: 1,
    scope: options.scope ?? "tenant",
    maxAttempts: resolveNumberSetting("Bulk import maxAttempts", { default: DEFAULT_MAX_ATTEMPTS, min: 1, max: 1_000 }, options.maxAttempts),
    retryDelayMs: 30_000,
    retryBackoffMultiplier: 2,
    timeoutMs: resolveNumberSetting("Bulk import timeoutMs", { default: DEFAULT_JOB_TIMEOUT_MS, min: 1, max: 2_147_483_647 }, options.timeoutMs),
    decodePayload: (input) => decodeImportPayload(definition.moduleKey, input),
    async execute(context): Promise<JobResult> {
      const { source, ...file } = context.payload
      try {
        const claim = await openBulkClaim<BulkImportCheckpoint>(options, context, emptyImportCheckpoint)
        const checkpoint = claim.checkpoint
        // The data file holds what was uploaded, so it goes as soon as every row is in. Should this fail, the cleanup job removes it.
        const finish = async (): Promise<JobResult> => {
          await objects.delete({ key: source.key }).catch(() => undefined)
          return { success: true, data: counts(checkpoint) }
        }
        if (checkpoint.complete) return finish()
        const bytes = (): AsyncGenerator<Uint8Array> => pinned(objectChunks(objects, { key: source.key, ...(source.version === undefined ? {} : { version: source.version }) }, context.signal), source.sha256)

        let total = 0
        for await (const row of readBulkRows(definition, bytes(), file)) {
          total = row.row
          context.signal?.throwIfAborted()
        }
        checkpoint.totalRows = total

        let session: TSession | null = null
        let inBatch = 0
        const endBatch = async (): Promise<void> => {
          const ended = session
          session = null
          if (ended === null) return
          try { await target.endBatch?.(ended) } catch { /* the rows are committed, so this cannot fail the import */ }
        }
        try {
          for await (const row of readBulkRows(definition, bytes(), file)) {
            if (row.row <= checkpoint.row) {
              if (row.row === checkpoint.row && row.endOffset !== checkpoint.offset) throw new BulkSourceChangedError()
              continue
            }
            if (rules.onError === "stop" && checkpoint.failed > 0) break
            context.signal?.throwIfAborted()
            if (session === null || inBatch >= rules.batchSize) {
              await endBatch()
              if (!(await claim.live())) return failed("BULK_STOPPED", "The import was cancelled or taken over", counts(checkpoint))
              session = await target.authorize(claim.authority, context.signal)
              if (session === null) return failed("BULK_AUTHORITY_DENIED", "The requester may no longer import", counts(checkpoint))
              await claim.save()
              inBatch = 0
            }
            inBatch += 1

            let plan: BulkRowPlan | (BulkRowResult & { ok: false })
            const pending = checkpoint.pending?.row === row.row ? checkpoint.pending : undefined
            if (pending) plan = pending.action === "create" ? { action: "create" } : { action: "update", id: pending.id!, ...(pending.version === undefined ? {} : { version: pending.version }) }
            else if (rules.mode === "create") plan = { action: "create" }
            else {
              plan = await target.plan(session, rules, row)
              if (!("ok" in plan)) {
                checkpoint.pending = { row: row.row, ...plan }
                await claim.save()
              }
            }

            const result: BulkRowResult = "ok" in plan ? plan : await target.write(session, plan, row, `bulk:${context.jobId}:${row.row}`)
            if (!result.ok) addRowError(checkpoint, { row: row.row, code: result.code, ...(result.column === undefined ? {} : { column: result.column }) }, rules.maxErrors)
            else if ((plan as BulkRowPlan).action === "create") checkpoint.created += 1
            else checkpoint.updated += 1
            checkpoint.row = row.row
            checkpoint.offset = row.endOffset
            delete checkpoint.pending
            await claim.save()
          }
        } finally {
          await endBatch()
        }
        await claim.save()
        if (rules.onError === "stop" && checkpoint.failed > 0) return failed("BULK_ROW_FAILED", "The import stopped at its first refused row. See the error report", counts(checkpoint))
        checkpoint.complete = true
        await claim.save()
        return finish()
      } catch (error) {
        return toJobResult(error)
      }
    },
  }
}

export interface BulkValidation extends BulkImportCounts {
  readonly rows: number
  readonly errors: readonly { readonly row: number; readonly code: string; readonly column?: string }[]
  readonly errorsTruncated: boolean
}

/**
 * A dry run: every check of an import that does not need a write. `created` and `updated` are what an import would do now.
 * It cannot see what only a write shows, such as two rows of the file that collide on a unique column.
 */
export async function validateBulkImport<TSession>(args: {
  readonly definition: BulkDefinition
  readonly objects: ObjectStore
  readonly target: BulkRowTarget<TSession>
  readonly session: TSession
  readonly payload: BulkImportPayload
  readonly signal?: AbortSignal
}): Promise<BulkValidation> {
  const { source, ...file } = args.payload
  const rules = args.definition.import!
  const checkpoint = emptyImportCheckpoint()
  const bytes = pinned(objectChunks(args.objects, { key: source.key, ...(source.version === undefined ? {} : { version: source.version }) }, args.signal), source.sha256)
  for await (const row of readBulkRows(args.definition, bytes, file)) {
    args.signal?.throwIfAborted()
    checkpoint.row = row.row
    const plan = rules.mode === "create" ? { action: "create" as const } : await args.target.plan(args.session, rules, row)
    const result = "ok" in plan ? plan : await args.target.check(args.session, plan, row)
    if (!result.ok) addRowError(checkpoint, { row: row.row, code: result.code, ...(result.column === undefined ? {} : { column: result.column }) }, rules.maxErrors)
    else if ((plan as BulkRowPlan).action === "create") checkpoint.created += 1
    else checkpoint.updated += 1
  }
  return {
    rows: checkpoint.row,
    created: checkpoint.created,
    updated: checkpoint.updated,
    failed: checkpoint.failed,
    errors: checkpoint.errors.map(([row, code, column]) => ({ row, code, ...(column === undefined ? {} : { column }) })),
    errorsTruncated: checkpoint.errorsTruncated,
  }
}
