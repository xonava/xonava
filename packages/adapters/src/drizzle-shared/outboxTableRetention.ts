import { and, asc, getTableColumns, inArray, type AnyColumn, type SQL } from "drizzle-orm"
import { ConfigurationError } from "@xonava/core/domain"
import { validateOutboxTablePrune, type OutboxDeliveryKey, type OutboxStore, type OutboxTablePruneRequest, type OutboxTablePruneResult, type OutboxTableRetentionPort } from "@xonava/core/events"

export interface OutboxTableRetentionOptions {
  /** The fenced outbox delivery store your relay appends to: prune asks it whether each old row's message is published. */
  readonly delivery: Pick<OutboxStore, "get">
  /**
   * Rebuilds a row's delivery key. Defaults to `{ messageId: row.id, scopeId: row.idempotencyScope }`, which is how the
   * outbox sinks write the event identity; supply it when the table has no `idempotencyScope` column.
   */
  readonly deliveryKey?: (row: Record<string, unknown>) => OutboxDeliveryKey
}

/** What differs per database: how a timestamp column is compared with the database clock, and the affected-row count. */
export interface OutboxTableRetentionDialect {
  readonly label: string
  olderThan(column: AnyColumn, olderThanMs: number): SQL
  affectedRows(result: unknown): number
}

interface RetentionSession {
  select(): { from(table: unknown): { where(condition: SQL | undefined): { orderBy(...columns: SQL[]): { limit(limit: number): Promise<unknown[]> } } } }
  delete(table: unknown): { where(condition: SQL | undefined): Promise<unknown> }
}

/** Delivery checks run this many at a time. */
const DELIVERY_CHECK_CONCURRENCY = 16

/**
 * Deletes rows of the transactional outbox table once their event is proven delivered. Old rows (by `createdAt` and
 * the database clock) are examined oldest first; a row is deleted only when the delivery store reports its message as
 * `published`, and the age is re-checked on delete. Rows not proven delivered are kept and counted as `undelivered`.
 */
export class OutboxTableRetention implements OutboxTableRetentionPort {
  private readonly id: AnyColumn
  private readonly createdAt: AnyColumn
  private readonly deliveryKey: (row: Record<string, unknown>) => OutboxDeliveryKey

  constructor(private readonly db: RetentionSession, private readonly table: unknown, private readonly dialect: OutboxTableRetentionDialect, private readonly options: OutboxTableRetentionOptions) {
    const columns = getTableColumns(table as never) as Record<string, AnyColumn | undefined>
    if (!columns.id || !columns.createdAt) throw new ConfigurationError(`${dialect.label} outbox table retention requires id and createdAt columns`)
    if (!options.deliveryKey && !columns.idempotencyScope) throw new ConfigurationError(`${dialect.label} outbox table retention requires an idempotencyScope column or a deliveryKey option`)
    this.id = columns.id
    this.createdAt = columns.createdAt
    this.deliveryKey = options.deliveryKey ?? ((row) => ({ messageId: String(row.id), scopeId: String(row.idempotencyScope) as OutboxDeliveryKey["scopeId"] }))
  }

  async prune(request: OutboxTablePruneRequest): Promise<OutboxTablePruneResult> {
    const { olderThanMs, limit } = validateOutboxTablePrune(request)
    const aged = this.dialect.olderThan(this.createdAt, olderThanMs)
    const rows = await this.db.select().from(this.table).where(aged).orderBy(asc(this.createdAt), asc(this.id)).limit(limit) as Record<string, unknown>[]
    const delivered: string[] = []
    for (let start = 0; start < rows.length; start += DELIVERY_CHECK_CONCURRENCY) {
      const batch = rows.slice(start, start + DELIVERY_CHECK_CONCURRENCY)
      const records = await Promise.all(batch.map((row) => this.options.delivery.get(this.deliveryKey(row))))
      batch.forEach((row, index) => { if (records[index]?.state === "published") delivered.push(String(row.id)) })
    }
    const deleted = delivered.length === 0 ? 0 : this.dialect.affectedRows(await this.db.delete(this.table).where(and(inArray(this.id, delivered), aged)))
    return { deleted, undelivered: rows.length - delivered.length }
  }
}
