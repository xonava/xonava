import { and, asc, getTableColumns, gt, eq, inArray, or, type AnyColumn, type SQL } from "drizzle-orm"
import { resolveIntegerSetting } from "./integerSetting"
import { ConfigurationError } from "@xonava/core/domain"
import { validateOutboxTablePrune, type OutboxDeliveryKey, type OutboxStore, type OutboxTablePruneRequest, type OutboxTablePruneResult, type OutboxTableRetentionPort } from "@xonava/core/events"

export interface OutboxTableRetentionOptions {
  /** The fenced outbox delivery store your relay appends to: prune asks it whether each old row's message is published. */
  readonly delivery: Pick<OutboxStore, "get"> & Partial<Pick<OutboxStore, "getMany">>
  /**
   * Rebuilds a row's delivery key. Defaults to `{ messageId: row.id, scopeId: row.idempotencyScope }`, which is how the
   * outbox sinks write the event identity; supply it when the table has no `idempotencyScope` column.
   */
  readonly deliveryKey?: (row: Record<string, unknown>) => OutboxDeliveryKey
  /** Without `getMany`, delivery checks that run at the same time (default 16, 1 to 256). A store with `getMany` ignores it. */
  readonly deliveryCheckConcurrency?: number
}

/** What differs per database: how a timestamp column is compared with the database clock, and the affected-row count. */
export interface OutboxTableRetentionDialect {
  readonly label: string
  olderThan(column: AnyColumn, olderThanMs: number): SQL
  /** Keeps rows a legal hold covers (by `tenantId`, or every row for a table without one). */
  unheld(table: unknown): SQL
  affectedRows(result: unknown): number
  /**
   * For a timestamp column more precise than a JavaScript Date: how to read it back losslessly (as text) and how to turn that text
   * into a comparable value, so the resume point of a sweep is exact. Absent, the column's own value is the resume point.
   */
  readonly exactTime?: { read(column: AnyColumn): SQL; param(column: AnyColumn, text: string): SQL }
  /** The most ids one DELETE may bind, where the database limits the parameters of a statement (D1). Absent, one DELETE takes the page. */
  readonly maxIdsPerDelete?: number
}

interface RetentionSession {
  select(fields?: Record<string, AnyColumn>): { from(table: unknown): { where(condition: SQL | undefined): { orderBy(...columns: SQL[]): { limit(limit: number): Promise<unknown[]> } } } }
  delete(table: unknown): { where(condition: SQL | undefined): Promise<unknown> }
}

const EXACT_CREATED_AT = "createdAtExact"

/** Without `getMany`, delivery checks run this many at a time unless `deliveryCheckConcurrency` says otherwise. */
const DEFAULT_DELIVERY_CHECK_CONCURRENCY = 16

/**
 * Deletes rows of the transactional outbox table once their event is proven delivered. Old rows (by `createdAt` and
 * the database clock) are examined oldest first; a row is deleted only when the delivery store reports its message as
 * `published`, and the age is re-checked on delete. Rows not proven delivered are kept and counted as `undelivered`.
 *
 * A page of rows is checked with one delivery read when the store has `getMany`. Each call resumes after the last row the
 * previous call examined, so a backlog of undelivered rows at the head is not read again on every call; once a call reaches
 * the end of the old rows the next one starts again from the oldest, which is when a row published in the meantime is seen.
 * The position is kept in memory per instance: a new process starts from the oldest row.
 */
export class OutboxTableRetention implements OutboxTableRetentionPort {
  private readonly id: AnyColumn
  private readonly createdAt: AnyColumn
  private readonly deliveryKey: (row: Record<string, unknown>) => OutboxDeliveryKey
  private readonly selection: Record<string, AnyColumn> | undefined
  private resumeAfter: { readonly createdAt: unknown; readonly id: unknown } | undefined
  private readonly exactColumns: Record<string, SQL> | undefined
  private readonly deliveryCheckConcurrency: number

  constructor(private readonly db: RetentionSession, private readonly table: unknown, private readonly dialect: OutboxTableRetentionDialect, private readonly options: OutboxTableRetentionOptions) {
    const columns = getTableColumns(table as never) as Record<string, AnyColumn | undefined>
    if (!columns.id || !columns.createdAt) throw new ConfigurationError(`${dialect.label} outbox table retention requires id and createdAt columns`)
    if (!options.deliveryKey && !columns.idempotencyScope) throw new ConfigurationError(`${dialect.label} outbox table retention requires an idempotencyScope column or a deliveryKey option`)
    this.deliveryCheckConcurrency = resolveIntegerSetting({ name: "deliveryCheckConcurrency", value: options.deliveryCheckConcurrency, defaultValue: DEFAULT_DELIVERY_CHECK_CONCURRENCY, min: 1, max: 256 })
    this.id = columns.id
    this.createdAt = columns.createdAt
    // The default key needs only the id and the scope; a custom deliveryKey may read any column, so it gets the whole row.
    this.exactColumns = dialect.exactTime ? { [EXACT_CREATED_AT]: dialect.exactTime.read(columns.createdAt).mapWith(String) } : undefined
    this.selection = options.deliveryKey ? (this.exactColumns ? { ...columns, ...this.exactColumns } as Record<string, AnyColumn> : undefined) : { id: columns.id, createdAt: columns.createdAt, idempotencyScope: columns.idempotencyScope!, ...this.exactColumns } as Record<string, AnyColumn>
    this.deliveryKey = options.deliveryKey ?? ((row) => ({ messageId: String(row.id), scopeId: String(row.idempotencyScope) as OutboxDeliveryKey["scopeId"] }))
  }

  async prune(request: OutboxTablePruneRequest): Promise<OutboxTablePruneResult> {
    const { olderThanMs, limit } = validateOutboxTablePrune(request)
    const aged = and(this.dialect.olderThan(this.createdAt, olderThanMs), this.dialect.unheld(this.table))!
    const after = this.resumeAfter
    const resumeAt = after === undefined ? undefined : this.dialect.exactTime ? this.dialect.exactTime.param(this.createdAt, String(after.createdAt)) : after.createdAt as never
    const unseen = after === undefined ? aged : and(aged, or(gt(this.createdAt, resumeAt), and(eq(this.createdAt, resumeAt), gt(this.id, after.id as never))))
    const rows = await this.db.select(...(this.selection ? [this.selection] : [])).from(this.table).where(unseen).orderBy(asc(this.createdAt), asc(this.id)).limit(limit) as Record<string, unknown>[]
    const last = rows[rows.length - 1]
    this.resumeAfter = rows.length === limit && last !== undefined ? { createdAt: this.exactColumns ? last[EXACT_CREATED_AT] : last.createdAt, id: last.id } : undefined
    const delivered: string[] = []
    const keys = rows.map((row) => this.deliveryKey(row))
    const records = await this.readDelivery(keys)
    rows.forEach((row, index) => { if (records[index]?.state === "published") delivered.push(String(row.id)) })
    let deleted = 0
    const group = this.dialect.maxIdsPerDelete ?? delivered.length
    for (let start = 0; start < delivered.length; start += group) deleted += this.dialect.affectedRows(await this.db.delete(this.table).where(and(inArray(this.id, delivered.slice(start, start + group)), aged)))
    return { deleted, undelivered: rows.length - delivered.length }
  }

  private async readDelivery(keys: readonly OutboxDeliveryKey[]): Promise<readonly ({ readonly state: string } | null | undefined)[]> {
    if (this.options.delivery.getMany) return keys.length === 0 ? [] : this.options.delivery.getMany(keys)
    const records: ({ readonly state: string } | null)[] = []
    for (let start = 0; start < keys.length; start += this.deliveryCheckConcurrency) {
      records.push(...await Promise.all(keys.slice(start, start + this.deliveryCheckConcurrency).map((key) => this.options.delivery.get(key))))
    }
    return records
  }
}
