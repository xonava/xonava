import { ConfigurationError, ConflictError, NotFoundError, ValidationError } from "../domain/errors"
import { Predicate } from "../domain/predicate"
import type { ObjectStore } from "../object-store/objectStore"
import { exportObjectKeys, type ExportProgress } from "./export"
import { governanceEntityKey, holdCovers, type LegalHold, type LegalHoldStore } from "./holds"
import type { GovernanceRequest, GovernanceRequestStore } from "./requests"
import { actOnRow, deletesRow, governedEntities, rowHeld, rowId, rowsAfter, type Governed, type GovernedEntity, type TenantPersistence } from "./rows"
import type { SubjectKeys } from "./subjectKeys"

const DEFAULT_MAX_STEPS = 1_000

/** Rows handled per step. Their ids go to the framework scrub in one call, far below D1's 100 bound values. */
export const ERASURE_BATCH = 20

export interface FrameworkScrubRequest {
  readonly tenantId: string
  /** Framework rows that name one of these resources are scrubbed. */
  readonly resources: readonly { readonly type: string; readonly id: string }[]
  /** Payloads that hold one of these as a JSON string are cleared. */
  readonly terms: readonly string[]
}

/** Removes a subject's values from the framework's own tables. Idempotent. Returns rows changed per table. */
export interface FrameworkDataScrubber {
  scrub(request: FrameworkScrubRequest): Promise<Readonly<Record<string, number>>>
}

export interface EntityErasureCounts {
  deleted: number
  anonymized: number
  unchanged: number
}

export interface ErasureProgress {
  step: number
  after?: string | number
  entities: Record<string, EntityErasureCounts>
  framework: Record<string, number>
  keyDestroyed: boolean
  /** False when the erasure was configured with no scrubber: the framework's own tables were then not touched. */
  frameworkScrubbed: boolean
  /** Export objects of the subject that were removed. */
  exportObjectsDeleted: number
  /** Why a request is `blocked` or `failed`: an error class or a hold id, never a value. */
  detail?: string
}

export interface SubjectErasureOptions {
  readonly entities: readonly GovernedEntity[]
  readonly persistence: TenantPersistence
  readonly holds: LegalHoldStore
  readonly requests: GovernanceRequestStore
  /** `null` states that the framework's own tables are left as they are; the report records it. */
  readonly scrubber: FrameworkDataScrubber | null
  /** Where exports are written. Required once the subject has an export request: erasure removes its objects. */
  readonly objects?: ObjectStore
  readonly keys?: SubjectKeys
  /** Retires cached reads of a changed row. */
  invalidate?(tenantId: string, entity: string, ids: readonly string[]): Promise<void>
  /** The final report: states and counts, no personal data. */
  audit(request: GovernanceRequest): Promise<void>
  readonly now?: () => Date
}

export interface SubjectErasure {
  /** One bounded step. A request that is completed, or that another worker moved meanwhile, is returned unchanged. */
  step(tenantId: string, requestId: string): Promise<GovernanceRequest>
  /** Steps until the request is completed, blocked or failed, or `maxSteps` is reached. A blocked or failed request is retried. */
  run(tenantId: string, requestId: string, maxSteps?: number): Promise<GovernanceRequest>
}

export const emptyErasureProgress = (): ErasureProgress => ({ step: 0, entities: {}, framework: {}, keyDestroyed: false, frameworkScrubbed: false, exportObjectsDeleted: 0 })

const blocking = (holds: readonly LegalHold[], governed: readonly Governed[], subject: { type: string; id: string }): LegalHold | undefined =>
  // A hold on one row is checked against each row, so it blocks only the subject that row belongs to.
  holds.find((hold) => hold.target.kind !== "resource" && governed.some((entity) => holdCovers(hold.target, { entity: entity.key, subject })))

export function createSubjectErasure(options: SubjectErasureOptions): SubjectErasure {
  if (options.scrubber === undefined) throw new ConfigurationError("createSubjectErasure refused: scrubber is not stated, so the framework tables could be left out unnoticed. Fix: pass the framework data scrubber, or null to leave them as they are.")
  const now = options.now ?? (() => new Date())
  const all = governedEntities(options.entities)
  const of = (subjectType: string) => all.filter((entity) => entity.governance.subject?.type === subjectType)

  async function save(request: GovernanceRequest, state: GovernanceRequest["state"], progress: ErasureProgress): Promise<GovernanceRequest> {
    const next: GovernanceRequest = { ...request, state, progress: progress as unknown as Record<string, unknown>, revision: request.revision + 1, updatedAt: now() }
    if (!(await options.requests.update(next))) return (await options.requests.get(request.tenantId, request.id))!
    if (state !== "running") await options.audit(next)
    return next
  }

  /** Scrubs under the shield; false when a hold covers the subject or one of the rows. */
  async function scrub(progress: ErasureProgress, request: FrameworkScrubRequest, covered: (active: readonly LegalHold[]) => boolean): Promise<boolean> {
    return options.holds.shield(request.tenantId, async (active) => {
      if (covered(active)) return false
      if (options.scrubber === null) return true
      progress.frameworkScrubbed = true
      for (const [table, count] of Object.entries(await options.scrubber.scrub(request))) progress.framework[table] = (progress.framework[table] ?? 0) + count
      return true
    })
  }

  /** Removes the objects of the subject's exports, then forgets their keys; an export still under way is failed with it. */
  async function removeExports(request: GovernanceRequest, progress: ErasureProgress): Promise<void> {
    const exports = (await options.requests.ofSubject(request.tenantId, request.subjectType, request.subjectId)).filter((other) => other.kind === "export")
    if (exports.length === 0) return
    if (options.objects === undefined) throw new ValidationError("The subject has export requests. Fix: pass the object store exports are written to as objects.")
    for (const other of exports) {
      for (const key of exportObjectKeys(other)) if (await options.objects.delete({ key })) progress.exportObjectsDeleted += 1
      const { manifestKey: _manifest, after: _after, ...rest } = other.progress as unknown as ExportProgress
      const next: GovernanceRequest = { ...other, state: other.state === "completed" ? "completed" : "failed", progress: { ...rest, parts: [] }, revision: other.revision + 1, updatedAt: now() }
      if (!(await options.requests.update(next))) throw new ConflictError("An export of the subject moved while it was being removed. Fix: run the erasure again.")
    }
  }

  async function step(tenantId: string, requestId: string): Promise<GovernanceRequest> {
    const request = await options.requests.get(tenantId, requestId)
    if (request === undefined || request.kind !== "erasure") throw new NotFoundError("Erasure request not found")
    if (request.state === "completed") return request
    const progress = structuredClone(request.progress) as unknown as ErasureProgress
    delete progress.detail
    const entities = of(request.subjectType)
    const subject = { type: request.subjectType, id: request.subjectId }
    const hold = blocking(await options.holds.active(tenantId), entities, subject)
    if (hold !== undefined) return save(request, "blocked", { ...progress, detail: `hold ${hold.id}` })
    try {
      const governed = entities[progress.step]
      if (governed === undefined) {
        // The subject's own id, after every row: then the key, so ciphertext anywhere becomes unreadable.
        await removeExports(request, progress)
        const last = { tenantId, resources: [{ type: request.subjectType, id: request.subjectId }], terms: [request.subjectId] }
        if (!(await scrub(progress, last, (active) => blocking(active, entities, subject) !== undefined))) return save(request, "blocked", { ...progress, detail: "a hold covers the subject" })
        if (options.keys !== undefined) {
          await options.keys.destroy({ tenantId, subjectType: request.subjectType, subjectId: request.subjectId })
          progress.keyDestroyed = true
        } else if (entities.some((entity) => Object.values(entity.governance.personalFields ?? {}).includes("destroy-key"))) {
          throw new ValidationError("destroy-key fields need subject keys")
        }
        return save(request, "completed", progress)
      }
      const persistence = options.persistence(tenantId)
      const rows = await rowsAfter(persistence, governed, Predicate.eq(governed.governance.subject!.field, request.subjectId), progress.after, ERASURE_BATCH)
      const counts = progress.entities[governed.key] ??= { deleted: 0, anonymized: 0, unchanged: 0 }
      if (rows.length > 0 && Object.keys(governed.governance.personalFields ?? {}).length > 0) {
        const ids = rows.map((row) => String(rowId(governed, row)))
        const types = [...new Set([governed.name, governanceEntityKey(governed.descriptor)])]
        const framework: FrameworkScrubRequest = { tenantId, resources: types.flatMap((type) => ids.map((id) => ({ type, id }))), terms: ids }
        // Before, so a crash after the rows are gone leaves nothing behind; after, for what the writes themselves recorded.
        const covered = (active: readonly LegalHold[]) => blocking(active, entities, subject) !== undefined || rows.some((row) => rowHeld(active, governed, row))
        if (!(await scrub(progress, framework, covered))) return save(request, "blocked", { ...progress, detail: "a hold covers a row" })
        for (const row of rows) {
          const outcome = await actOnRow(persistence, options.holds, tenantId, governed, row, deletesRow(governed) ? "delete" : "anonymize")
          if (outcome === "held") return save(request, "blocked", { ...progress, detail: "a hold covers a row" })
          counts[outcome] += 1
        }
        if (!(await scrub(progress, framework, covered))) return save(request, "blocked", { ...progress, detail: "a hold covers a row" })
        await options.invalidate?.(tenantId, governed.key, ids)
      } else {
        counts.unchanged += rows.length
      }
      if (rows.length < ERASURE_BATCH) {
        progress.step += 1
        delete progress.after
      } else {
        progress.after = rowId(governed, rows[rows.length - 1]!)
      }
      return save(request, "running", progress)
    } catch (error) {
      // A concurrent writer: the next run repeats the step.
      if (error instanceof ConflictError) return save(request, "running", progress)
      return save(request, "failed", { ...progress, detail: error instanceof Error ? error.name : "Error" })
    }
  }

  return Object.freeze({
    step,
    async run(tenantId: string, requestId: string, maxSteps = DEFAULT_MAX_STEPS) {
      let request = await step(tenantId, requestId)
      for (let taken = 1; taken < maxSteps && request.state === "running"; taken += 1) request = await step(tenantId, requestId)
      return request
    },
  })
}
