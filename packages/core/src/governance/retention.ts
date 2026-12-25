import { ValidationError } from "../domain/errors"
import { Predicate } from "../domain/predicate"
import type { RetentionPrune } from "../execution/retentionRunner"
import { pruneCountOf } from "../operation/pruneCount"
import type { LegalHoldStore } from "./holds"
import { actOnRow, deletesRow, governedEntities, rowHeld, rowId, rowsAfter, type Governed, type GovernedEntity, type TenantPersistence } from "./rows"

const DEFAULT_PRUNE_LIMIT = 100

const DAY_MS = 86_400_000
/** Rows read per page; an `in`-free keyset read, so it stays far below D1's 100 bound values. */
const PAGE = 50

export interface BusinessRetentionSummary {
  readonly tenantId: string
  readonly entity: string
  readonly deleted: number
  readonly anonymized: number
  readonly held: number
}

export interface BusinessRetentionOptions {
  readonly entities: readonly GovernedEntity[]
  readonly persistence: TenantPersistence
  readonly holds: LegalHoldStore
  /** The tenants to visit, in a stable order. */
  tenants(): Promise<readonly string[]>
  /** Receives counts only, never row values, once per tenant and entity that had a due row. */
  audit(summary: BusinessRetentionSummary): Promise<void>
  readonly now?: () => Date
}

/**
 * One `RetentionPrune` per governed entity that declares `retention`, for `createRetentionRunner`. A run walks the due rows of
 * each tenant in primary key order; what it acted on is no longer due (deleted, or already anonymized), so a run that stops
 * anywhere is resumed by the next one. Held rows are passed over.
 */
export function createBusinessRetentionPrunes(options: BusinessRetentionOptions, limit = DEFAULT_PRUNE_LIMIT): readonly RetentionPrune[] {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new ValidationError("Business retention limit must be a positive integer")
  const now = options.now ?? (() => new Date())
  return governedEntities(options.entities).filter((governed) => governed.governance.retention !== undefined).map((governed): RetentionPrune => {
    const rule = governed.governance.retention!
    const due = () => Predicate.lt(rule.after, new Date(now().getTime() - rule.days * DAY_MS).toISOString())
    const action = rule.action === "delete" || deletesRow(governed) ? "delete" : "anonymize"
    return {
      name: `governance.retention.${governed.key}`,
      limit,
      async run(batch, io) {
        let changed = 0
        for (const tenantId of await options.tenants()) {
          if (changed >= batch || io?.signal?.aborted) break
          changed += await sweep(options, governed, tenantId, due(), action, batch - changed, io?.signal)
        }
        return { deleted: changed }
      },
      async count(cap) {
        let total = 0
        for (const tenantId of await options.tenants()) {
          const persistence = options.persistence(tenantId)
          const holds = await options.holds.active(tenantId)
          let after: string | number | undefined
          while (total <= cap) {
            const rows = await rowsAfter(persistence, governed, due(), after, PAGE)
            total += rows.filter((row) => !rowHeld(holds, governed, row)).length
            if (rows.length < PAGE) break
            after = rowId(governed, rows[rows.length - 1]!)
          }
        }
        return pruneCountOf(Math.min(total, cap + 1), cap)
      },
    }
  })
}

async function sweep(options: BusinessRetentionOptions, governed: Governed, tenantId: string, due: ReturnType<typeof Predicate.lt>, action: "delete" | "anonymize", budget: number, signal: AbortSignal | undefined): Promise<number> {
  const persistence = options.persistence(tenantId)
  const tally = { deleted: 0, anonymized: 0, held: 0 }
  let after: string | number | undefined
  while (tally.deleted + tally.anonymized < budget && !signal?.aborted) {
    const rows = await rowsAfter(persistence, governed, due, after, PAGE)
    for (const row of rows) {
      if (tally.deleted + tally.anonymized >= budget) break
      // The due condition goes into the write too: a row whose date moved since it was read stays.
      const outcome = await actOnRow(persistence, options.holds, tenantId, governed, row, action, due)
      if (outcome !== "unchanged") tally[outcome] += 1
      after = rowId(governed, row)
    }
    if (rows.length < PAGE) break
  }
  if (tally.deleted + tally.anonymized + tally.held > 0) await options.audit({ tenantId, entity: governed.key, ...tally })
  return tally.deleted + tally.anonymized
}
