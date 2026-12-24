import { and, asc, eq, getTableColumns, gt, gte, inArray, lt, ne, sql, type AnyColumn, type SQL, type Table } from "drizzle-orm"
import { WEBHOOK_DELIVERY_ENTITY, WEBHOOK_ENDPOINT_ENTITY, webhookDeliveryFromRow, webhookDeliveryRow, webhookEndpointFromRow, webhookEndpointRow, type ListWebhookDeliveries, type WebhookStore } from "@xonava/core/webhooks"
import { LegalHoldError } from "@xonava/core/governance"
import { tenantNotHeld, type HoldTables } from "./holdGuard"
import type { DrizzleEntityRegistryLike } from "./defineDrizzleEntity.js"

/** The columns both webhook tables have in every dialect. */
export interface WebhookTables {
  readonly webhookEndpoints: object
  readonly webhookDeliveries: object
}

type Row = Record<string, unknown>
type Columns = Record<string, AnyColumn>

/**
 * Registers the webhook tables on the registry of the application's persistence provider. A store that cannot join a
 * transaction (D1) needs it: management commits its writes and audit record as one batch through that provider.
 */
export function registerWebhookEntities<TTable extends Table>(registry: DrizzleEntityRegistryLike<TTable>, tables: { readonly webhookEndpoints: TTable; readonly webhookDeliveries: TTable }): void {
  registry.register(WEBHOOK_ENDPOINT_ENTITY, tables.webhookEndpoints, getTableColumns(tables.webhookEndpoints) as Record<string, AnyColumn>)
  registry.register(WEBHOOK_DELIVERY_ENTITY, tables.webhookDeliveries, getTableColumns(tables.webhookDeliveries) as Record<string, AnyColumn>)
}

/** What differs between the dialects. `db` is the Drizzle database or transaction. */
export interface WebhookStoreDriver {
  /** The part of the Drizzle query builder every dialect shares. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly db: any
  readonly tables: WebhookTables
  insertIgnore(table: object, values: Row): Promise<unknown>
  affected(result: unknown): number
  /** Adds one to the endpoint's failure counter in one statement and returns it, or null when no row matched. */
  increment(table: object, where: SQL): Promise<number | null>
  /** Runs statements so that all or none apply. */
  atomically(statements: (db: WebhookStoreDriver["db"]) => unknown[]): Promise<void>
  /** Where legal holds are read, next to the delivery table. */
  readonly holds: HoldTables
}

/** At most this many ids per prune statement, within D1's 100 bound values. */
const PRUNE_CHUNK = 90

export function createSqlWebhookStore(driver: WebhookStoreDriver): WebhookStore {
  const { db } = driver
  const endpoints = driver.tables.webhookEndpoints as unknown as Columns
  const deliveries = driver.tables.webhookDeliveries as unknown as Columns
  const endpointTable = driver.tables.webhookEndpoints
  const deliveryTable = driver.tables.webhookDeliveries
  const mine = (tenantId: string, id: string): SQL => and(eq(endpoints.tenantId!, tenantId), eq(endpoints.id!, id))!
  const first = async (table: object, where: SQL): Promise<Row | undefined> => ((await db.select().from(table).where(where).limit(1)) as Row[])[0]

  const free = (column: AnyColumn, lock = true): SQL => tenantNotHeld(driver.holds, column, lock)
  /** A hold of the tenant keeps its endpoints and deliveries. */
  async function assertDeletable(tenantId: string): Promise<void> {
    const found = (await db.select({ one: sql`1` }).from(endpointTable).where(and(eq(endpoints.tenantId!, tenantId), sql`NOT ${free(endpoints.tenantId!, false)}`)).limit(1)) as unknown[]
    if (found.length > 0) throw new LegalHoldError("webhook endpoints")
  }

  return {
    assertDeletable,
    async insertEndpoint(record) {
      await db.insert(endpointTable).values({ ...webhookEndpointRow(record), consecutiveFailures: record.consecutiveFailures })
    },
    async getEndpoint(tenantId, id) {
      const row = await first(endpointTable, mine(tenantId, id))
      return row === undefined ? null : webhookEndpointFromRow(row)
    },
    async listEndpoints(tenantId, { after, limit }) {
      const where = and(eq(endpoints.tenantId!, tenantId), after === undefined ? undefined : gt(endpoints.id!, after))
      return ((await db.select().from(endpointTable).where(where).orderBy(asc(endpoints.id!)).limit(limit)) as Row[]).map(webhookEndpointFromRow)
    },
    async updateEndpoint(record, expectedVersion) {
      const { id: _id, tenantId: _tenant, createdAt: _createdAt, ...values } = webhookEndpointRow(record)
      return driver.affected(await db.update(endpointTable).set(values).where(and(mine(record.tenantId, record.id), eq(endpoints.version!, expectedVersion)))) > 0
    },
    async deleteDeliveries(tenantId, endpointId) {
      const mineOnes = and(eq(deliveries.tenantId!, tenantId), eq(deliveries.endpointId!, endpointId))!
      const held = async () => ((await db.select({ one: sql`1` }).from(deliveryTable).where(and(mineOnes, sql`NOT ${free(deliveries.tenantId!, false)}`)).limit(1)) as unknown[]).length > 0
      if (await held()) throw new LegalHoldError("webhook deliveries")
      await db.delete(deliveryTable).where(and(mineOnes, free(deliveries.tenantId!)))
      // A hold placed in between kept the rows.
      if (await held()) throw new LegalHoldError("webhook deliveries")
    },
    async deleteEndpoint(tenantId, id) {
      if ((await first(endpointTable, mine(tenantId, id))) === undefined) return false
      await assertDeletable(tenantId)
      await driver.atomically((tx) => [
        tx.delete(deliveryTable).where(and(eq(deliveries.tenantId!, tenantId), eq(deliveries.endpointId!, id), free(deliveries.tenantId!))),
        tx.delete(endpointTable).where(and(mine(tenantId, id), free(endpoints.tenantId!))),
      ])
      if ((await first(endpointTable, mine(tenantId, id))) !== undefined) throw new LegalHoldError("webhook endpoints")
      return true
    },
    async recordEndpointOutcome(tenantId, id, success) {
      if (!success) return driver.increment(endpointTable, mine(tenantId, id))
      const result = await db.update(endpointTable).set({ consecutiveFailures: 0 }).where(mine(tenantId, id))
      return driver.affected(result) > 0 ? 0 : null
    },
    async insertDelivery(record) {
      await driver.insertIgnore(deliveryTable, webhookDeliveryRow(record))
      const row = await first(deliveryTable, and(eq(deliveries.endpointId!, record.endpointId), eq(deliveries.eventId!, record.eventId))!)
      if (row === undefined) throw new Error("The webhook delivery was not stored")
      return { created: row.id === record.id, delivery: webhookDeliveryFromRow(row) }
    },
    async getDelivery(tenantId, id) {
      const row = await first(deliveryTable, and(eq(deliveries.tenantId!, tenantId), eq(deliveries.id!, id))!)
      return row === undefined ? null : webhookDeliveryFromRow(row)
    },
    async listDeliveries(tenantId, query: ListWebhookDeliveries) {
      const where = and(
        eq(deliveries.tenantId!, tenantId), eq(deliveries.endpointId!, query.endpointId),
        query.status === undefined ? undefined : eq(deliveries.status!, query.status),
        query.from === undefined ? undefined : gte(deliveries.createdAt!, query.from),
        query.to === undefined ? undefined : lt(deliveries.createdAt!, query.to),
        query.after === undefined ? undefined : gt(deliveries.id!, query.after),
      )
      return ((await db.select().from(deliveryTable).where(where).orderBy(asc(deliveries.id!)).limit(query.limit)) as Row[]).map(webhookDeliveryFromRow)
    },
    async updateDelivery(record, expected) {
      const { id: _id, tenantId: _tenant, endpointId: _endpoint, eventId: _event, createdAt: _createdAt, ...values } = webhookDeliveryRow(record)
      const where = and(eq(deliveries.tenantId!, record.tenantId), eq(deliveries.id!, record.id), eq(deliveries.attempts!, expected.attempts), eq(deliveries.generation!, expected.generation))
      return driver.affected(await db.update(deliveryTable).set(values).where(where)) > 0
    },
    async pruneDeliveries(before, limit) {
      // Finished rows only, both when chosen and when deleted: a replay may make one pending in between.
      const finished = and(inArray(deliveries.status!, [sql.raw("'succeeded'"), sql.raw("'failed'"), sql.raw("'skipped'")]), lt(deliveries.updatedAt!, before))!
      let deleted = 0
      while (deleted < limit) {
        const ids = ((await db.select({ id: deliveries.id! }).from(deliveryTable).where(and(finished, free(deliveries.tenantId!, false))).limit(Math.min(PRUNE_CHUNK, limit - deleted))) as Row[]).map((row) => row.id as string)
        if (ids.length === 0) break
        const count = driver.affected(await db.delete(deliveryTable).where(and(inArray(deliveries.id!, ids), finished, ne(deliveries.status!, sql.raw("'pending'")), free(deliveries.tenantId!))))
        deleted += count
        if (count === 0) break
      }
      return deleted
    },
  }
}
