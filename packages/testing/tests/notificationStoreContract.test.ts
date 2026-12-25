import { insertNotificationCommand, NOTIFICATION_ENTITY, type NotificationRecord } from "@xonava/core/notifications"
import { expect, it } from "vitest"
import { createInMemoryNotificationStore, createInMemorySemanticBatchProvider, runNotificationStoreContractTests } from "../src/index"

runNotificationStoreContractTests({ name: "in-memory", create: () => createInMemoryNotificationStore() })

it("the in-memory batch leaves the first notification of a key and goes on, as the databases do", async () => {
  const provider = createInMemorySemanticBatchProvider()
  const record = (id: string, dedupeKey: string): NotificationRecord => ({ id, scopeId: "s", tenantId: "t1", recipientId: "u1", type: "note", payloadVersion: 1, payload: "{}", subjectType: null, subjectId: null, dedupeKey, folder: "inbox", unread: true, createdAt: "2030-01-01T00:00:00.000Z", readAt: null, expiresAt: "2031-01-01T00:00:00.000Z" })
  await provider.executeSemanticAtomicBatch([insertNotificationCommand(record("ntf_a", "k"))])
  const results = await provider.executeSemanticAtomicBatch([insertNotificationCommand(record("ntf_b", "k")), insertNotificationCommand(record("ntf_c", "l"))])
  expect(results).toMatchObject([{ result: { affectedRows: 0 } }, { result: { affectedRows: 1 } }])
  expect(provider.rows(NOTIFICATION_ENTITY.name).map((row) => row.id)).toEqual(["ntf_a", "ntf_c"])
})
