import { ForbiddenError, NotFoundError } from "../domain/errors"
import { Predicate } from "../domain/predicate"
import type { ObjectStore } from "../object-store/objectStore"
import { holdCovers, type LegalHoldStore } from "./holds"
import type { GovernanceRequest, GovernanceRequestStore } from "./requests"
import { governedEntities, rowId, rowsAfter, type GovernedEntity, type Row, type TenantPersistence } from "./rows"

/** Rows per part: one object per page, so a step holds one page in memory. */
export const EXPORT_PAGE = 100

export interface ExportPart {
  readonly key: string
  readonly entity: string
  readonly rows: number
  readonly sha256: string
}

export interface ExportProgress {
  step: number
  after?: string | number
  full: boolean
  parts: ExportPart[]
  manifestKey?: string
}

/** The caller's read rules: `null` leaves a row out, and the returned object is what is written (masked). */
export type ExportView = (entity: string, row: Row) => Row | null | Promise<Row | null>

export interface SubjectExportOptions {
  readonly entities: readonly GovernedEntity[]
  readonly persistence: TenantPersistence
  readonly requests: GovernanceRequestStore
  readonly objects: ObjectStore
  /** Stated in the manifest as not included. */
  readonly exclusions?: readonly string[]
  readonly now?: () => Date
}

const prefixOf = (tenantId: string, requestId: string) => `governance-exports/${encodeURIComponent(tenantId)}/${encodeURIComponent(requestId)}`
const partKey = (prefix: string, index: number) => `${prefix}/${String(index).padStart(5, "0")}.ndjson`

/**
 * Every object an export request may have written: the recorded parts, the next part (a step that stopped between writing and
 * recording it) and the manifest.
 */
export function exportObjectKeys(request: GovernanceRequest): readonly string[] {
  const { parts } = request.progress as unknown as ExportProgress
  const prefix = prefixOf(request.tenantId, request.id)
  return [...new Set([...parts.map((part) => part.key), partKey(prefix, parts.length), `${prefix}/manifest.json`])]
}

export interface SubjectExport {
  /** One bounded step; `view` is required unless the request was authorized as a full export. */
  step(tenantId: string, requestId: string, view?: ExportView): Promise<GovernanceRequest>
  run(tenantId: string, requestId: string, view?: ExportView): Promise<GovernanceRequest>
  /** Removes the objects of one expired export. Returns how many were removed. */
  expire(tenantId: string, requestId: string, holds: LegalHoldStore): Promise<number>
}

const hex = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> => [...new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("")

export function createSubjectExport(options: SubjectExportOptions): SubjectExport {
  const now = options.now ?? (() => new Date())
  const all = governedEntities(options.entities)

  async function get(tenantId: string, id: string): Promise<GovernanceRequest> {
    const request = await options.requests.get(tenantId, id)
    if (request === undefined || request.kind !== "export") throw new NotFoundError("Export request not found")
    return request
  }

  async function write(key: string, text: string, contentType: string): Promise<string> {
    const body = new TextEncoder().encode(text)
    await options.objects.put({ key, body, contentLength: body.byteLength, contentType })
    return hex(body)
  }

  async function step(tenantId: string, requestId: string, view?: ExportView): Promise<GovernanceRequest> {
    const request = await get(tenantId, requestId)
    if (request.state === "completed") return request
    const progress = structuredClone(request.progress) as unknown as ExportProgress
    if (!progress.full && view === undefined) throw new ForbiddenError("An export that was not authorized as full needs the caller's view")
    const entities = all.filter((entity) => entity.governance.subject?.type === request.subjectType)
    const prefix = prefixOf(tenantId, requestId)
    const erasing = async () => (await options.requests.ofSubject(tenantId, request.subjectType, request.subjectId)).some((other) => other.kind === "erasure")
    const refuse = async () => {
      const failed: GovernanceRequest = { ...request, state: "failed", progress: { ...request.progress, detail: "subject erasure requested" }, revision: request.revision + 1, updatedAt: now() }
      return (await options.requests.update(failed)) ? failed : get(tenantId, requestId)
    }
    if (await erasing()) return refuse()
    let written: string | undefined
    const governed = entities[progress.step]
    let state: GovernanceRequest["state"] = "running"
    if (governed === undefined) {
      const manifest = {
        requestId, subjectType: request.subjectType, full: progress.full, createdAt: now().toISOString(), expiresAt: request.expiresAt?.toISOString() ?? null,
        entities: entities.map((entity) => ({ entity: entity.key, rows: progress.parts.filter((part) => part.entity === entity.key).reduce((sum, part) => sum + part.rows, 0) })),
        parts: progress.parts, exclusions: options.exclusions ?? [],
      }
      progress.manifestKey = `${prefix}/manifest.json`
      written = progress.manifestKey
      await write(written, JSON.stringify(manifest), "application/json")
      state = "completed"
    } else {
      const rows = await rowsAfter(options.persistence(tenantId), governed, Predicate.eq(governed.governance.subject!.field, request.subjectId), progress.after, EXPORT_PAGE)
      const lines: string[] = []
      for (const row of rows) {
        const shown = progress.full ? row : await view!(governed.key, row)
        if (shown !== null) lines.push(JSON.stringify(shown))
      }
      if (lines.length > 0) {
        // Named by position, so a repeated step overwrites its own part.
        const key = partKey(prefix, progress.parts.length)
        written = key
        const sha256 = await write(key, `${lines.join("\n")}\n`, "application/x-ndjson")
        progress.parts.push({ key, entity: governed.key, rows: lines.length, sha256 })
      }
      if (rows.length < EXPORT_PAGE) {
        progress.step += 1
        delete progress.after
      } else {
        progress.after = rowId(governed, rows[rows.length - 1]!)
      }
    }
    // An erasure requested while this step was writing: what it wrote is removed here, the rest by the erasure.
    if (written !== undefined && (await erasing())) {
      await options.objects.delete({ key: written })
      return refuse()
    }
    const next: GovernanceRequest = { ...request, state, progress: progress as unknown as Record<string, unknown>, revision: request.revision + 1, updatedAt: now() }
    return (await options.requests.update(next)) ? next : get(tenantId, requestId)
  }

  return Object.freeze({
    step,
    async run(tenantId: string, requestId: string, view?: ExportView) {
      let request = await step(tenantId, requestId, view)
      while (request.state === "running") request = await step(tenantId, requestId, view)
      return request
    },
    async expire(tenantId: string, requestId: string, holds: LegalHoldStore) {
      const request = await get(tenantId, requestId)
      if (request.expiresAt === null || request.expiresAt > now()) return 0
      const subject = { type: request.subjectType, id: request.subjectId }
      if ((await holds.active(tenantId)).some((hold) => holdCovers(hold.target, { entity: "", subject }))) return 0
      const progress = request.progress as unknown as ExportProgress
      let removed = 0
      for (const key of [...progress.parts.map((part) => part.key), ...(progress.manifestKey ? [progress.manifestKey] : [])]) if (await options.objects.delete({ key })) removed += 1
      return removed
    },
  })
}

