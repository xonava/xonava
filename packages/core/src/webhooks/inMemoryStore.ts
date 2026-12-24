import type { ListWebhookDeliveries, WebhookDeliveryRecord, WebhookEndpointRecord, WebhookStore } from "./types"

/**
 * A single-process store for tests and local development. It keeps nothing across restarts, and its writes are not undone
 * when the transaction it joins rolls back. It needs a persistence provider with transactions.
 */
export function createInMemoryWebhookStore(): WebhookStore {
  const endpoints = new Map<string, WebhookEndpointRecord>()
  const deliveries = new Map<string, WebhookDeliveryRecord>()
  const copy = <T>(value: T): T => structuredClone(value)
  const own = <T extends { readonly tenantId: string }>(record: T | undefined, tenantId: string): T | null => (record !== undefined && record.tenantId === tenantId ? copy(record) : null)
  const byId = <T extends { readonly id: string }>(rows: Iterable<T>): T[] => [...rows].sort((a, b) => (a.id < b.id ? -1 : 1))
  const store: WebhookStore = {
    bind: () => store,
    async insertEndpoint(record) {
      if (endpoints.has(record.id)) throw new Error("duplicate webhook endpoint id")
      endpoints.set(record.id, copy(record))
    },
    async getEndpoint(tenantId, id) {
      return own(endpoints.get(id), tenantId)
    },
    async listEndpoints(tenantId, { after, limit }) {
      return copy(byId(endpoints.values()).filter((row) => row.tenantId === tenantId && (after === undefined || row.id > after)).slice(0, limit))
    },
    async updateEndpoint(record, expectedVersion) {
      const current = endpoints.get(record.id)
      if (current?.tenantId !== record.tenantId || current.version !== expectedVersion) return false
      // The failure counter belongs to recordEndpointOutcome: a management write must not undo a concurrent count.
      endpoints.set(record.id, { ...copy(record), consecutiveFailures: current.consecutiveFailures })
      return true
    },
    async assertDeletable() {},
    async deleteDeliveries(tenantId, endpointId) {
      for (const [id, row] of deliveries) if (row.tenantId === tenantId && row.endpointId === endpointId) deliveries.delete(id)
    },
    async deleteEndpoint(tenantId, id) {
      if (endpoints.get(id)?.tenantId !== tenantId) return false
      endpoints.delete(id)
      for (const [key, row] of deliveries) if (row.endpointId === id) deliveries.delete(key)
      return true
    },
    async recordEndpointOutcome(tenantId, id, success) {
      const current = endpoints.get(id)
      if (current?.tenantId !== tenantId) return null
      const consecutiveFailures = success ? 0 : current.consecutiveFailures + 1
      endpoints.set(id, { ...current, consecutiveFailures })
      return consecutiveFailures
    },
    async insertDelivery(record) {
      const existing = [...deliveries.values()].find((row) => row.endpointId === record.endpointId && row.eventId === record.eventId)
      if (existing !== undefined) return { created: false, delivery: copy(existing) }
      deliveries.set(record.id, copy(record))
      return { created: true, delivery: copy(record) }
    },
    async getDelivery(tenantId, id) {
      return own(deliveries.get(id), tenantId)
    },
    async listDeliveries(tenantId, query: ListWebhookDeliveries) {
      const { endpointId, status, from, to, after, limit } = query
      return copy(byId(deliveries.values()).filter((row) => row.tenantId === tenantId && row.endpointId === endpointId && (status === undefined || row.status === status)
        && (from === undefined || row.createdAt >= from) && (to === undefined || row.createdAt < to) && (after === undefined || row.id > after)).slice(0, limit))
    },
    async updateDelivery(record, expected) {
      const current = deliveries.get(record.id)
      if (current?.tenantId !== record.tenantId || current.attempts !== expected.attempts || current.generation !== expected.generation) return false
      deliveries.set(record.id, copy(record))
      return true
    },
    async pruneDeliveries(before, limit) {
      const old = byId(deliveries.values()).filter((row) => row.status !== "pending" && row.updatedAt < before).slice(0, limit)
      for (const row of old) deliveries.delete(row.id)
      return old.length
    },
  }
  return store
}
