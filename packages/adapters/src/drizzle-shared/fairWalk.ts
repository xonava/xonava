/**
 * The index walks of a fair claim on PostgreSQL and D1. Both step through `jobs_tenant_claim_idx` `(tenant_id, priority, run_at, id)` one index
 * seek per distinct value, so finding due work never reads the jobs that are not due: a tenant with a million jobs scheduled for later costs the
 * same seeks as a tenant with one. The walk yields its rows in index order and lazily, so an outer LIMIT stops it at the groups it needs.
 */
import { sql, type AnyColumn, type SQL } from "drizzle-orm"

export interface FairWalkColumns {
  readonly tenantId: AnyColumn
  readonly priority: AnyColumn
  readonly status: AnyColumn
}

/** The predicate of the partial index, as literals: a bound parameter would keep the database from proving that the index covers the query. */
export function openJobs(j: FairWalkColumns): SQL {
  return sql`${j.status} IN ('pending', 'retrying', 'running')`
}

/**
 * `(tenant t, priority p)` for every distinct pair that has open jobs, tenants ascending, within `tenant_id > after` and `<= through`. After the last
 * priority of a tenant comes one row with a NULL priority. `only` restricts the walk to one tenant.
 */
export function tenantPairs(table: unknown, j: FairWalkColumns, bounds: { readonly after?: string; readonly through?: string; readonly only?: string }): SQL {
  const within = sql`${openJobs(j)} AND ${j.tenantId} IS NOT NULL${bounds.through === undefined ? sql`` : sql` AND ${j.tenantId} <= ${bounds.through}`}${bounds.only === undefined ? sql`` : sql` AND ${j.tenantId} = ${bounds.only}`}`
  const first = (column: AnyColumn, past: SQL) => sql`(SELECT ${column} FROM ${table} WHERE ${within}${past} ORDER BY ${j.tenantId}, ${j.priority} LIMIT 1)`
  const start = bounds.after === undefined ? sql`` : sql` AND ${j.tenantId} > ${bounds.after}`
  const nextTenant = sql` AND ${j.tenantId} > w.t`
  return sql`(WITH RECURSIVE walk(t, p) AS (
    SELECT ${first(j.tenantId, start)}, ${first(j.priority, start)}
    UNION ALL
    SELECT CASE WHEN w.p IS NULL THEN ${first(j.tenantId, nextTenant)} ELSE w.t END,
      CASE WHEN w.p IS NULL THEN ${first(j.priority, nextTenant)} ELSE (SELECT ${j.priority} FROM ${table} WHERE ${openJobs(j)} AND ${j.tenantId} = w.t AND ${j.priority} > w.p ORDER BY ${j.priority} LIMIT 1) END
    FROM walk w WHERE w.t IS NOT NULL
  ) SELECT t, p FROM walk) AS due_walk`
}

/** `p` for every distinct priority above `after` at which the group (a condition on `tenant_id`) has open jobs, ascending, ending with one NULL row. */
export function groupPriorities(table: unknown, j: FairWalkColumns, group: SQL, after: number | undefined): SQL {
  const next = (past: SQL) => sql`(SELECT ${j.priority} FROM ${table} WHERE ${openJobs(j)} AND ${group}${past} ORDER BY ${j.priority} LIMIT 1)`
  return sql`(WITH RECURSIVE walk(p) AS (
    SELECT ${next(after === undefined ? sql`` : sql` AND ${j.priority} > ${after}`)}
    UNION ALL
    SELECT ${next(sql` AND ${j.priority} > w.p`)} FROM walk w WHERE w.p IS NOT NULL
  ) SELECT p FROM walk) AS due_walk`
}
