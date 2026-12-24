import { describe, expect, it } from "vitest"
import type { WebhookDeliveryRecord, WebhookEndpointRecord, WebhookStore } from "@xonava/core/webhooks"

export interface WebhookStoreContractOptions {
  readonly name: string
  /** A store over tables that may hold other tests' rows: every case uses tenants of its own. */
  create(): Promise<WebhookStore> | WebhookStore
}

/** The behaviour every `WebhookStore` has: tenant scope, compare-and-set, one delivery per endpoint and event, bounded prune. */
export function runWebhookStoreContractTests(options: WebhookStoreContractOptions): void {
  let sequence = 0
  const unique = (prefix: string): string => `${prefix}-${Date.now().toString(36)}-${(sequence++).toString(36).padStart(4, "0")}`
  const at = (minute: number): string => `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`
  const endpoint = (tenantId: string, patch: Partial<WebhookEndpointRecord> = {}): WebhookEndpointRecord => ({
    id: unique("whe"), tenantId, url: "https://example.com/hook", description: "d", eventTypes: ["a.created", "b.created"], status: "active",
    secrets: [{ sealed: "xdoc1.sealed", createdAt: at(0) }], consecutiveFailures: 0, version: 1, createdAt: at(0), updatedAt: at(0), ...patch,
  })
  const delivery = (owner: WebhookEndpointRecord, patch: Partial<WebhookDeliveryRecord> = {}): WebhookDeliveryRecord => ({
    id: unique("whd"), tenantId: owner.tenantId, endpointId: owner.id, eventId: unique("evt"), eventType: "a.created", body: '{"n":"é ✓"}',
    status: "pending", attempts: 0, generation: 1, history: [], createdAt: at(1), updatedAt: at(1), ...patch,
  })

  describe(`${options.name} webhook store contract`, () => {
    it("round-trips endpoints and hides them from other tenants", async () => {
      const store = await options.create()
      const [mine, other] = [unique("t"), unique("t")]
      const record = endpoint(mine, { statusReason: "why" })
      await store.insertEndpoint(record)
      expect(await store.getEndpoint(mine, record.id)).toEqual(record)
      expect(await store.getEndpoint(other, record.id)).toBeNull()
      expect(await store.listEndpoints(other, { limit: 10 })).toEqual([])
      expect(await store.updateEndpoint({ ...record, tenantId: other, version: 2 }, 1)).toBe(false)
      expect(await store.recordEndpointOutcome(other, record.id, false)).toBeNull()
      expect(await store.deleteEndpoint(other, record.id)).toBe(false)
      expect(await store.getEndpoint(mine, record.id)).toEqual(record)
    })

    it("pages endpoints by id", async () => {
      const store = await options.create()
      const tenant = unique("t")
      const records = [endpoint(tenant), endpoint(tenant), endpoint(tenant)]
      for (const record of records) await store.insertEndpoint(record)
      const first = await store.listEndpoints(tenant, { limit: 2 })
      expect(first.map((row) => row.id)).toEqual(records.slice(0, 2).map((row) => row.id))
      expect((await store.listEndpoints(tenant, { limit: 2, after: first[1]!.id })).map((row) => row.id)).toEqual([records[2]!.id])
    })

    it("updates an endpoint only at the expected version, without undoing the failure counter", async () => {
      const store = await options.create()
      const record = endpoint(unique("t"))
      await store.insertEndpoint(record)
      expect(await store.recordEndpointOutcome(record.tenantId, record.id, false)).toBe(1)
      expect(await store.recordEndpointOutcome(record.tenantId, record.id, false)).toBe(2)
      expect(await store.updateEndpoint({ ...record, status: "paused", version: 2 }, 1)).toBe(true)
      expect(await store.updateEndpoint({ ...record, status: "disabled", version: 2 }, 1)).toBe(false)
      expect(await store.getEndpoint(record.tenantId, record.id)).toEqual({ ...record, status: "paused", version: 2, consecutiveFailures: 2 })
      expect(await store.recordEndpointOutcome(record.tenantId, record.id, true)).toBe(0)
    })

    it("counts concurrent failures exactly", async () => {
      const store = await options.create()
      const record = endpoint(unique("t"))
      await store.insertEndpoint(record)
      const counts = await Promise.all(Array.from({ length: 8 }, () => store.recordEndpointOutcome(record.tenantId, record.id, false)))
      expect([...counts].sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    })

    it("keeps one delivery per endpoint and event, also when inserted concurrently", async () => {
      const store = await options.create()
      const owner = endpoint(unique("t"))
      await store.insertEndpoint(owner)
      const first = delivery(owner)
      const results = await Promise.all(Array.from({ length: 4 }, () => store.insertDelivery({ ...first, id: unique("whd") })))
      expect(results.filter((result) => result.created)).toHaveLength(1)
      expect(new Set(results.map((result) => result.delivery.id)).size).toBe(1)
      expect(await store.listDeliveries(owner.tenantId, { endpointId: owner.id, limit: 10 })).toHaveLength(1)
      const second = endpoint(owner.tenantId)
      await store.insertEndpoint(second)
      expect((await store.insertDelivery(delivery(second, { eventId: first.eventId }))).created).toBe(true)
    })

    it("updates a delivery only at the expected attempt and generation, within its tenant", async () => {
      const store = await options.create()
      const owner = endpoint(unique("t"))
      await store.insertEndpoint(owner)
      const record = delivery(owner)
      await store.insertDelivery(record)
      const done: WebhookDeliveryRecord = { ...record, status: "succeeded", attempts: 1, history: [{ attempt: 1, generation: 1, at: at(2), durationMs: 5, status: 200 }], updatedAt: at(2) }
      expect(await store.updateDelivery({ ...done, tenantId: unique("t") }, { attempts: 0, generation: 1 })).toBe(false)
      expect(await store.updateDelivery(done, { attempts: 0, generation: 2 })).toBe(false)
      const raced = await Promise.all([store.updateDelivery(done, { attempts: 0, generation: 1 }), store.updateDelivery(done, { attempts: 0, generation: 1 })])
      expect(raced.filter(Boolean)).toHaveLength(1)
      expect(await store.getDelivery(owner.tenantId, record.id)).toEqual(done)
      expect(await store.getDelivery(unique("t"), record.id)).toBeNull()
    })

    it("lists deliveries by status and creation window, oldest first", async () => {
      const store = await options.create()
      const owner = endpoint(unique("t"))
      await store.insertEndpoint(owner)
      const records = [delivery(owner, { createdAt: at(1) }), delivery(owner, { createdAt: at(2), status: "failed" }), delivery(owner, { createdAt: at(3) })]
      for (const record of records) await store.insertDelivery(record)
      const ids = async (query: object) => (await store.listDeliveries(owner.tenantId, { endpointId: owner.id, limit: 10, ...query })).map((row) => row.id)
      expect(await ids({})).toEqual(records.map((row) => row.id))
      expect(await ids({ status: "failed" })).toEqual([records[1]!.id])
      expect(await ids({ from: at(2), to: at(3) })).toEqual([records[1]!.id])
      expect(await ids({ after: records[0]!.id, limit: 1 })).toEqual([records[1]!.id])
      expect(await store.listDeliveries(unique("t"), { endpointId: owner.id, limit: 10 })).toEqual([])
    })

    it("deletes an endpoint with its deliveries", async () => {
      const store = await options.create()
      const owner = endpoint(unique("t"))
      await store.insertEndpoint(owner)
      const record = delivery(owner)
      await store.insertDelivery(record)
      expect(await store.deleteEndpoint(owner.tenantId, owner.id)).toBe(true)
      expect(await store.getEndpoint(owner.tenantId, owner.id)).toBeNull()
      expect(await store.getDelivery(owner.tenantId, record.id)).toBeNull()
    })

    it("removes the delivery rows of one tenant's endpoint only", async () => {
      const store = await options.create()
      const owner = endpoint(unique("t"))
      await store.insertEndpoint(owner)
      const record = delivery(owner)
      await store.insertDelivery(record)
      await store.deleteDeliveries(unique("t"), owner.id)
      expect(await store.getDelivery(owner.tenantId, record.id)).not.toBeNull()
      await store.deleteDeliveries(owner.tenantId, owner.id)
      expect(await store.getDelivery(owner.tenantId, record.id)).toBeNull()
    })

    it("prunes only finished deliveries older than the bound, at most the limit", async () => {
      const store = await options.create()
      const owner = endpoint(unique("t"))
      await store.insertEndpoint(owner)
      const old = (status: WebhookDeliveryRecord["status"]) => delivery(owner, { status, updatedAt: "2001-01-01T00:00:00.000Z" })
      const records = [old("succeeded"), old("failed"), old("skipped"), old("pending"), delivery(owner, { status: "succeeded" })]
      for (const record of records) await store.insertDelivery(record)
      expect(await store.pruneDeliveries("2002-01-01T00:00:00.000Z", 2)).toBe(2)
      expect(await store.pruneDeliveries("2002-01-01T00:00:00.000Z", 200)).toBe(1)
      expect(await store.listDeliveries(owner.tenantId, { endpointId: owner.id, limit: 10 })).toHaveLength(2)
    })
  })
}
