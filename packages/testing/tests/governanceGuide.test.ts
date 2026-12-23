// The executed example of docs/guides/data-governance.md.
import { expect, it } from "vitest"
import { createGovernanceHttpHandler, createGovernanceManagement, createSubjectKeys, ERASED } from "@xonava/core/governance"
import { createInMemoryGovernanceRequestStore, createInMemoryLegalHoldStore, createInMemorySubjectKeyStore } from "../src/governance"

it("runs the data governance guide example", async () => {
  const holds = createInMemoryLegalHoldStore()
  const management = createGovernanceManagement({
    holds,
    requests: createInMemoryGovernanceRequestStore(),
    authorize: (action, caller) => caller.actorId === "privacy-officer",
    audit: async () => {},
  })
  const handle = createGovernanceHttpHandler(management, { caller: () => ({ tenantId: "acme", actorId: "privacy-officer" }) })
  const placed = await handle(new Request("https://app.test/governance/holds", {
    method: "POST",
    body: JSON.stringify({ target: { kind: "subject", subjectType: "customer", subjectId: "c-1" }, reason: "open dispute 17" }),
  }))
  expect(placed.status).toBe(200)
  expect(await holds.active("acme")).toHaveLength(1)

  const material = new Uint8Array(32).fill(1) // use createSecretFieldKeys in an application
  const fieldKey = { id: "v1", material }
  const keys = createSubjectKeys(createInMemorySubjectKeyStore(), { currentKey: async () => fieldKey, keyById: async () => fieldKey })
  const subject = { tenantId: "acme", subjectType: "customer", subjectId: "c-1" }
  const sealed = await keys.encrypt(subject, "diagnosis")
  expect(await keys.decrypt(subject, sealed)).toBe("diagnosis")
  await keys.destroy(subject)
  expect(await keys.decrypt(subject, sealed)).toBe(ERASED)
  await expect(keys.encrypt(subject, "again")).rejects.toThrow(/destroyed/)
})
