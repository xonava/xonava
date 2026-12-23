// The executed example of docs/guides/data-governance.md.
import { expect, it } from "vitest"
import { createGovernanceManagement, createSubjectKeys, ERASED } from "@xonava/core/governance"
import type { SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { governanceEnvironment, governanceRequestContext } from "../integration/shared/governanceRequest.js"
import { createInMemoryApprovalProvider } from "../src/in-memory-approvals"
import { createInMemoryGovernanceRequestStore, createInMemoryLegalHoldStore, createInMemorySubjectKeyStore } from "../src/governance"

it("runs the data governance guide example", async () => {
  const backing = createInMemoryApprovalProvider()
  const provider = backing.persistence as SemanticAtomicBatchProvider
  const holds = createInMemoryLegalHoldStore(provider)
  const management = createGovernanceManagement({
    provider, holds, requests: createInMemoryGovernanceRequestStore(provider),
    environment: { ...governanceEnvironment(), auditSinkFactory: backing.auditSinkFactory },
    authorize: ({ request }) => request.identity.actor.id === "privacy-officer",
  })
  const officer = governanceRequestContext("privacy-officer", "acme") // your application's RequestContext
  await management.placeHold(officer, { target: { kind: "subject", subjectType: "customer", subjectId: "c-1" }, reason: "open dispute 17" })
  expect(await holds.active("acme")).toHaveLength(1)
  expect(backing.audit().map((record) => record.action)).toEqual(["governance.hold.place"])
  await expect(management.listHolds(governanceRequestContext("someone-else", "acme"))).rejects.toThrow(/not allowed/i)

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
