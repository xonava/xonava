/*
 * The stored form of the two records, shared by the SQL stores and by management on a store that cannot join a
 * transaction (D1): there the writes are semantic atomic-batch commands, committed with the audit record.
 */
import { Predicate } from "../domain/predicate"
import { checkCommand, deleteCommand, insertCommand, updateCommand, type AtomicBatchCommand } from "../persistence/atomicBatchCommands"
import type { EntityDescriptor } from "../persistence/provider"
import type { WebhookDeliveryRecord, WebhookEndpointRecord } from "./types"

export type WebhookRow = Record<string, unknown>

export const webhookEndpointFromRow = (row: WebhookRow): WebhookEndpointRecord => ({
  id: row.id as string, tenantId: row.tenantId as string, url: row.url as string, description: row.description as string,
  eventTypes: JSON.parse(row.eventTypes as string) as string[], status: row.status as WebhookEndpointRecord["status"],
  ...(row.statusReason === null || row.statusReason === undefined ? {} : { statusReason: row.statusReason as string }),
  secrets: JSON.parse(row.secrets as string) as WebhookEndpointRecord["secrets"], consecutiveFailures: Number(row.consecutiveFailures),
  version: Number(row.version), createdAt: row.createdAt as string, updatedAt: row.updatedAt as string,
})

/** Every column but the failure counter, which only delivery outcomes and `resume` write after the insert. */
export const webhookEndpointRow = (record: WebhookEndpointRecord): WebhookRow => ({
  id: record.id, tenantId: record.tenantId, url: record.url, description: record.description, eventTypes: JSON.stringify(record.eventTypes),
  status: record.status, statusReason: record.statusReason ?? null, secrets: JSON.stringify(record.secrets), version: record.version,
  createdAt: record.createdAt, updatedAt: record.updatedAt,
})

export const webhookDeliveryFromRow = (row: WebhookRow): WebhookDeliveryRecord => ({
  id: row.id as string, tenantId: row.tenantId as string, endpointId: row.endpointId as string, eventId: row.eventId as string,
  eventType: row.eventType as string, body: row.body as string, status: row.status as WebhookDeliveryRecord["status"],
  attempts: Number(row.attempts), generation: Number(row.generation), history: JSON.parse(row.history as string) as WebhookDeliveryRecord["history"],
  createdAt: row.createdAt as string, updatedAt: row.updatedAt as string,
})

export const webhookDeliveryRow = (record: WebhookDeliveryRecord): WebhookRow => ({ ...record, history: JSON.stringify(record.history) })

const text = { type: "string" } as const
const integer = { type: "integer" } as const

export const WEBHOOK_ENDPOINT_ENTITY: EntityDescriptor<WebhookRow> = {
  name: "xonavaWebhookEndpoint",
  primaryKey: "id",
  fields: { id: text, tenantId: text, url: text, description: text, eventTypes: text, status: text, statusReason: { type: "string", nullable: true }, secrets: text, consecutiveFailures: integer, version: integer, createdAt: text, updatedAt: text },
}

export const WEBHOOK_DELIVERY_ENTITY: EntityDescriptor<WebhookRow> = {
  name: "xonavaWebhookDelivery",
  primaryKey: "id",
  fields: { id: text, tenantId: text, endpointId: text, eventId: text, eventType: text, body: text, status: text, attempts: integer, generation: integer, history: text, createdAt: text, updatedAt: text },
}

export const insertWebhookEndpointCommand = (record: WebhookEndpointRecord): AtomicBatchCommand =>
  insertCommand({ entity: WEBHOOK_ENDPOINT_ENTITY, values: { ...webhookEndpointRow(record), consecutiveFailures: record.consecutiveFailures } })

const endpointAt = (tenantId: string, version: number) => Predicate.and(Predicate.eq("tenantId", tenantId), Predicate.eq("version", version))

/** Fails the whole batch unless the stored version is still `expectedVersion`. */
export function updateWebhookEndpointCommand(record: WebhookEndpointRecord, expectedVersion: number, resetFailures = false): AtomicBatchCommand {
  const { id: _id, tenantId: _tenant, createdAt: _createdAt, ...values } = webhookEndpointRow(record)
  return updateCommand({ entity: WEBHOOK_ENDPOINT_ENTITY, id: record.id, values: { ...values, ...(resetFailures ? { consecutiveFailures: 0 } : {}) }, condition: endpointAt(record.tenantId, expectedVersion) })
}

export const deleteWebhookEndpointCommand = (record: WebhookEndpointRecord): AtomicBatchCommand =>
  deleteCommand({ entity: WEBHOOK_ENDPOINT_ENTITY, id: record.id, condition: endpointAt(record.tenantId, record.version) })

/** Fails the batch unless the endpoint is unchanged, for a write that depends on its state. */
export const checkWebhookEndpointCommand = (record: WebhookEndpointRecord): AtomicBatchCommand =>
  checkCommand({ entity: WEBHOOK_ENDPOINT_ENTITY, id: record.id, condition: endpointAt(record.tenantId, record.version) })

export const insertWebhookDeliveryCommand = (record: WebhookDeliveryRecord): AtomicBatchCommand =>
  insertCommand({ entity: WEBHOOK_DELIVERY_ENTITY, values: webhookDeliveryRow(record) })

export function updateWebhookDeliveryCommand(record: WebhookDeliveryRecord, expected: { readonly attempts: number; readonly generation: number }): AtomicBatchCommand {
  const { id: _id, tenantId: _tenant, endpointId: _endpoint, eventId: _event, createdAt: _createdAt, ...values } = webhookDeliveryRow(record)
  return updateCommand({
    entity: WEBHOOK_DELIVERY_ENTITY, id: record.id, values,
    condition: Predicate.and(Predicate.eq("tenantId", record.tenantId), Predicate.eq("attempts", expected.attempts), Predicate.eq("generation", expected.generation)),
  })
}
