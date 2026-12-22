/**
 * The index walk of a fair claim on MySQL, over `jobs_tenant_claim_idx` `(claimable, tenant_id, priority, run_at, id)`: which tenants and priorities
 * have open jobs whose `run_at` has passed. PostgreSQL and D1 walk it with one recursive query (`drizzle-shared/fairWalk.ts`); MySQL does not seek
 * a range on a value of the outer row, so such a query reads the index from its start at every step. Here every bound is a constant: a statement
 * reads at most {@link WALK_CHUNK} index entries and the next one starts past the last `(tenant, priority)` it saw. A pair costs at most one
 * chunk however many jobs it holds, and small pairs share a chunk.
 */
export const WALK_CHUNK = 256

export type WalkRows = (sql: string, params: unknown[]) => Promise<readonly Record<string, unknown>[]>

export interface TenantPair { readonly tenant: string; readonly priority: number }

/** The pairs of the tenants after `after` and up to `through` that have a passed `run_at`, tenants then priorities ascending. `only` restricts the walk to one tenant. */
export async function* tenantPairs(query: WalkRows, jobs: string, now: Date, bounds: { readonly after?: string; readonly through?: string; readonly only?: string }): AsyncGenerator<TenantPair> {
  let past: { readonly tenant: string; readonly priority?: number } | undefined = bounds.after === undefined ? undefined : { tenant: bounds.after }
  for (;;) {
    const where = ["claimable=1", "tenant_id IS NOT NULL"]
    const params: unknown[] = []
    if (bounds.through !== undefined) { where.push("tenant_id<=?"); params.push(bounds.through) }
    if (bounds.only !== undefined) { where.push("tenant_id=?"); params.push(bounds.only) }
    if (past !== undefined && past.priority === undefined) { where.push("tenant_id>?"); params.push(past.tenant) }
    else if (past !== undefined) { where.push("(tenant_id>? OR (tenant_id=? AND priority>?))"); params.push(past.tenant, past.tenant, past.priority) }
    const rows = await query(`SELECT tenant_id,priority,run_at<=? AS due FROM ${jobs} WHERE ${where.join(" AND ")} ORDER BY tenant_id,priority,run_at LIMIT ${WALK_CHUNK}`, [now, ...params])
    for (const row of rows) {
      const tenant = String(row.tenant_id), priority = Number(row.priority)
      if (past !== undefined && past.tenant === tenant && past.priority === priority) continue
      past = { tenant, priority }
      // The first entry of a pair has its earliest run_at.
      if (Number(row.due) === 1) yield { tenant, priority }
    }
    if (rows.length < WALK_CHUNK) return
  }
}

/** The priorities above `after` at which the group (a condition on `tenant_id`) has a passed `run_at`, ascending. */
export async function* groupPriorities(query: WalkRows, jobs: string, now: Date, group: { readonly where: string; readonly params: readonly unknown[] }, after: number | undefined): AsyncGenerator<number> {
  let past = after
  for (;;) {
    const rows = await query(`SELECT priority,run_at<=? AS due FROM ${jobs} j WHERE j.claimable=1 AND ${group.where}${past === undefined ? "" : " AND priority>?"} ORDER BY priority,run_at LIMIT ${WALK_CHUNK}`, [now, ...group.params, ...(past === undefined ? [] : [past])])
    for (const row of rows) {
      const priority = Number(row.priority)
      if (priority === past) continue
      past = priority
      if (Number(row.due) === 1) yield priority
    }
    if (rows.length < WALK_CHUNK) return
  }
}
