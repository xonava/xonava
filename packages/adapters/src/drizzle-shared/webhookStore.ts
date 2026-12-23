import { and, asc, eq, gt, gte, inArray, lt, ne, sql, type AnyColumn, type SQL } from "drizzle-orm"
import type { ListWebhookDeliveries, WebhookDeliveryRecord, WebhookEndpointRecord, WebhookStore } from "@xonava/core/webhooks"

/** The columns both webhook tables have in every dialect. */
export interface WebhookTables {
  readonly webhookEndpoints: object
  readonly webhookDeliveries: object
}

type Row = Record<string, unknown>
type Columns = Record<string, AnyColumn>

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
}

/** At most this many ids per prune statement, within D1's 100 bound values. */
const PRUNE_CHUNK = 90

const endpointOf = (row: Row): WebhookEndpointRecord => ({
  id: row.id as string, tenantId: row.tenantId as string, url: row.url as string, description: row.description as string,
  eventTypes: JSON.parse(row.eventTypes as string) as string[], status: row.status as WebhookEndpointRecord["status"],
  ...(row.statusReason === null || row.statusReason === undefined ? {} : { statusReason: row.statusReason as string }),
  secrets: JSON.parse(row.secrets as string) as WebhookEndpointRecord["secrets"], consecutiveFailures: Number(row.consecutiveFailures),
  version: Number(row.version), createdAt: row.createdAt as string, updatedAt: row.updatedAt as string,
})

/** Every column but the failure counter, which only `recordEndpointOutcome` writes after the insert. */
const endpointValues = (record: WebhookEndpointRecord): Row => ({
  id: record.id, tenantId: record.tenantId, url: record.url, description: record.description, eventTypes: JSON.stringify(record.eventTypes),
  status: record.status, statusReason: record.statusReason ?? null, secrets: JSON.stringify(record.secrets), version: record.version,
  createdAt: record.createdAt, updatedAt: record.updatedAt,
})

const deliveryOf = (row: Row): WebhookDeliveryRecord => ({
  id: row.id as string, tenantId: row.tenantId as string, endpointId: row.endpointId as string, eventId: row.eventId as string,
  eventType: row.eventType as string, body: row.body as string, status: row.status as WebhookDeliveryRecord["status"],
  attempts: Number(row.attempts), generation: Number(row.generation), history: JSON.parse(row.history as string) as WebhookDeliveryRecord["history"],
  createdAt: row.createdAt as string, updatedAt: row.updatedAt as string,
})

const deliveryValues = (record: WebhookDeliveryRecord): Row => ({ ...record, history: JSON.stringify(record.history) })

export function createSqlWebhookStore(driver: WebhookStoreDriver): WebhookStore {
  const { db } = driver
  const endpoints = driver.tables.webhookEndpoints as unknown as Columns
  const deliveries = driver.tables.webhookDeliveries as unknown as Columns
  const endpointTable = driver.tables.webhookEndpoints
  const deliveryTable = driver.tables.webhookDeliveries
  const mine = (tenantId: string, id: string): SQL => and(eq(endpoints.tenantId!, tenantId), eq(endpoints.id!, id))!
  const first = async (table: object, where: SQL): Promise<Row | undefined> => ((await db.select().from(table).where(where).limit(1)) as Row[])[0]

  return {
    async insertEndpoint(record) {
      await db.insert(endpointTable).values({ ...endpointValues(record), consecutiveFailures: record.consecutiveFailures })
    },
    async getEndpoint(tenantId, id) {
      const row = await first(endpointTable, mine(tenantId, id))
      return row === undefined ? null : endpointOf(row)
    },
    async listEndpoints(tenantId, { after, limit }) {
      const where = and(eq(endpoints.tenantId!, tenantId), after === undefined ? undefined : gt(endpoints.id!, after))
      return ((await db.select().from(endpointTable).where(where).orderBy(asc(endpoints.id!)).limit(limit)) as Row[]).map(endpointOf)
    },
    async updateEndpoint(record, expectedVersion) {
      const { id: _id, tenantId: _tenant, createdAt: _createdAt, ...values } = endpointValues(record)
      return driver.affected(await db.update(endpointTable).set(values).where(and(mine(record.tenantId, record.id), eq(endpoints.version!, expectedVersion)))) > 0
    },
    async deleteEndpoint(tenantId, id) {
      if ((await first(endpointTable, mine(tenantId, id))) === undefined) return false
      await driver.atomically((tx) => [
        tx.delete(deliveryTable).where(and(eq(deliveries.tenantId!, tenantId), eq(deliveries.endpointId!, id))),
        tx.delete(endpointTable).where(mine(tenantId, id)),
      ])
      return true
    },
    async recordEndpointOutcome(tenantId, id, success) {
      if (!success) return driver.increment(endpointTable, mine(tenantId, id))
      const result = await db.update(endpointTable).set({ consecutiveFailures: 0 }).where(mine(tenantId, id))
      return driver.affected(result) > 0 ? 0 : null
    },
    async insertDelivery(record) {
      await driver.insertIgnore(deliveryTable, deliveryValues(record))
      const row = await first(deliveryTable, and(eq(deliveries.endpointId!, record.endpointId), eq(deliveries.eventId!, record.eventId))!)
      if (row === undefined) throw new Error("The webhook delivery was not stored")
      return { created: row.id === record.id, delivery: deliveryOf(row) }
    },
    async getDelivery(tenantId, id) {
      const row = await first(deliveryTable, and(eq(deliveries.tenantId!, tenantId), eq(deliveries.id!, id))!)
      return row === undefined ? null : deliveryOf(row)
    },
    async listDeliveries(tenantId, query: ListWebhookDeliveries) {
      const where = and(
        eq(deliveries.tenantId!, tenantId), eq(deliveries.endpointId!, query.endpointId),
        query.status === undefined ? undefined : eq(deliveries.status!, query.status),
        query.from === undefined ? undefined : gte(deliveries.createdAt!, query.from),
        query.to === undefined ? undefined : lt(deliveries.createdAt!, query.to),
        query.after === undefined ? undefined : gt(deliveries.id!, query.after),
      )
      return ((await db.select().from(deliveryTable).where(where).orderBy(asc(deliveries.id!)).limit(query.limit)) as Row[]).map(deliveryOf)
    },
    async updateDelivery(record, expected) {
      const { id: _id, tenantId: _tenant, endpointId: _endpoint, eventId: _event, createdAt: _createdAt, ...values } = deliveryValues(record)
      const where = and(eq(deliveries.tenantId!, record.tenantId), eq(deliveries.id!, record.id), eq(deliveries.attempts!, expected.attempts), eq(deliveries.generation!, expected.generation))
      return driver.affected(await db.update(deliveryTable).set(values).where(where)) > 0
    },
    async pruneDeliveries(before, limit) {
      // Finished rows only, both when chosen and when deleted: a replay may make one pending in between.
      const finished = and(inArray(deliveries.status!, [sql.raw("'succeeded'"), sql.raw("'failed'"), sql.raw("'skipped'")]), lt(deliveries.updatedAt!, before))!
      let deleted = 0
      while (deleted < limit) {
        const ids = ((await db.select({ id: deliveries.id! }).from(deliveryTable).where(finished).limit(Math.min(PRUNE_CHUNK, limit - deleted))) as Row[]).map((row) => row.id as string)
        if (ids.length === 0) break
        const count = driver.affected(await db.delete(deliveryTable).where(and(inArray(deliveries.id!, ids), finished, ne(deliveries.status!, sql.raw("'pending'")))))
        deleted += count
        if (count === 0) break
      }
      return deleted
    },
  }
}
