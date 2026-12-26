import { resolveNumberSetting } from "../domain/settings"
import type { JobDefinition, JobResult, JobScope } from "../execution/types"
import type { ObjectStore } from "../object-store/objectStore"
import { sha256Hex } from "../serialization/sha256"
import { csvCellText, csvLine } from "./csvWrite"
import type { BulkDefinition } from "./definition"
import { failed, openBulkClaim, toJobResult, type BulkJobStores } from "./jobSupport"
import type { BulkPageSource } from "./targets"
import { assertBulkFileOptions, type BulkFileOptions } from "./rows"

const DEFAULT_MAX_ATTEMPTS = 5
const DEFAULT_JOB_TIMEOUT_MS = 60 * 60 * 1000

export interface BulkExportPayload extends BulkFileOptions {
  readonly moduleKey: string
  /** The filters and sort, as the query string of a list request. */
  readonly query: string
  /** The object key prefix of this export's files. */
  readonly prefix: string
}

export interface BulkExportPart {
  readonly sha256: string
  readonly rows: number
  readonly bytes: number
}

export interface BulkExportCheckpoint {
  readonly v: 1
  cursor: string | null
  rows: number
  parts: BulkExportPart[]
  expiresAt?: string
}

export interface BulkExportManifest extends BulkExportCheckpoint {
  readonly format: "csv" | "ndjson"
  readonly fields: readonly string[]
}

export interface BulkExportJobOptions<TSession> extends BulkJobStores {
  readonly definition: BulkDefinition
  readonly objects: ObjectStore
  readonly source: BulkPageSource<TSession>
  readonly scope?: JobScope
  readonly timeoutMs?: number
  readonly maxAttempts?: number
  readonly now?: () => Date
}

export function bulkExportJobType(moduleKey: string): string {
  return `bulk.export.${moduleKey}`
}

export function bulkPartKey(prefix: string, part: number): string {
  return `${prefix}/part-${String(part).padStart(5, "0")}`
}

function encodePart(rows: readonly Readonly<Record<string, unknown>>[], fields: readonly string[], file: BulkFileOptions, first: boolean): Uint8Array {
  let text = ""
  if (file.format === "ndjson") {
    for (const row of rows) text += `${JSON.stringify(Object.fromEntries(fields.filter((field) => Object.hasOwn(row, field)).map((field) => [field, row[field]])))}\n`
  } else {
    const guard = file.formulaGuard !== false
    // Only the first part has the header, so the parts joined in order are one CSV file.
    if (first) text += csvLine(fields, file.delimiter)
    for (const row of rows) text += csvLine(fields.map((field) => csvCellText(Object.hasOwn(row, field) ? row[field] : undefined, guard)), file.delimiter)
  }
  return new TextEncoder().encode(text)
}

/**
 * An export as an ordinary job. It reads cursor pages through the list route under the requester's current rights, writes them as
 * parts, and saves the cursor after each part, so a retry continues there. A part is written again under the same key at most
 * once. The pages are separate reads: the files are not one snapshot.
 */
export function createBulkExportJob<TSession>(options: BulkExportJobOptions<TSession>): JobDefinition<BulkExportPayload> {
  const { definition, objects, source } = options
  const rules = definition.export
  if (!rules) throw new TypeError(`Export is not enabled for ${definition.moduleKey}`)
  return {
    type: bulkExportJobType(definition.moduleKey),
    version: 1,
    scope: options.scope ?? "tenant",
    maxAttempts: resolveNumberSetting("Bulk export maxAttempts", { default: DEFAULT_MAX_ATTEMPTS, min: 1, max: 1_000 }, options.maxAttempts),
    retryDelayMs: 30_000,
    retryBackoffMultiplier: 2,
    timeoutMs: resolveNumberSetting("Bulk export timeoutMs", { default: DEFAULT_JOB_TIMEOUT_MS, min: 1, max: 2_147_483_647 }, options.timeoutMs),
    decodePayload(input) {
      const payload = input as BulkExportPayload
      if (payload?.moduleKey !== definition.moduleKey || typeof payload.query !== "string" || typeof payload.prefix !== "string") throw new TypeError("The bulk export payload is not valid for this entity")
      assertBulkFileOptions(payload)
      return payload
    },
    async execute(context): Promise<JobResult> {
      const payload = context.payload
      try {
        const claim = await openBulkClaim<BulkExportCheckpoint>(options, context, () => ({ v: 1, cursor: null, rows: 0, parts: [] }))
        const checkpoint = claim.checkpoint
        const put = async (key: string, body: Uint8Array): Promise<void> => {
          await objects.put({ key, body, contentLength: body.byteLength, ...(context.signal ? { signal: context.signal } : {}) })
        }
        while (checkpoint.expiresAt === undefined) {
          context.signal?.throwIfAborted()
          if (!(await claim.live())) return failed("BULK_STOPPED", "The export was cancelled or taken over")
          const session = await source.authorize(claim.authority, context.signal)
          if (session === null) return failed("BULK_AUTHORITY_DENIED", "The requester may no longer export")
          const rows: Readonly<Record<string, unknown>>[] = []
          let cursor = checkpoint.cursor
          do {
            const page = await source.page(session, payload.query, cursor)
            rows.push(...page.rows)
            cursor = page.nextCursor
            context.signal?.throwIfAborted()
          } while (cursor !== null && rows.length < rules.partRows)
          if (checkpoint.rows + rows.length > rules.maxRows || (cursor !== null && checkpoint.rows + rows.length >= rules.maxRows)) {
            return failed("BULK_TOO_MANY_ROWS", `The export has more than ${rules.maxRows} rows. Narrow the filters`)
          }
          if (rows.length > 0 || checkpoint.parts.length === 0) {
            const body = encodePart(rows, rules.fields, payload, checkpoint.parts.length === 0)
            await put(bulkPartKey(payload.prefix, checkpoint.parts.length + 1), body)
            checkpoint.parts.push({ sha256: sha256Hex(body), rows: rows.length, bytes: body.byteLength })
          }
          checkpoint.rows += rows.length
          checkpoint.cursor = cursor
          if (cursor === null) checkpoint.expiresAt = new Date((options.now?.() ?? new Date()).getTime() + rules.lifetimeMs).toISOString()
          await claim.save()
        }
        const manifest: BulkExportManifest = { ...checkpoint, format: payload.format, fields: rules.fields }
        await put(`${payload.prefix}/manifest.json`, new TextEncoder().encode(JSON.stringify(manifest)))
        return { success: true, data: { rows: checkpoint.rows, parts: checkpoint.parts.length, expiresAt: checkpoint.expiresAt } }
      } catch (error) {
        return toJobResult(error)
      }
    },
  }
}
