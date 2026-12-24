import { beforeEach, describe } from "vitest"
import { registerGovernanceStoreContract, type GovernanceStores } from "../src/contracts/governanceStores"
import { createInMemoryGovernanceRequestStore, createInMemoryLegalHoldStore, createInMemorySubjectKeyStore } from "../src/governance"

describe("in-memory governance stores", () => {
  let stores: GovernanceStores
  beforeEach(() => { stores = { holds: createInMemoryLegalHoldStore(), requests: createInMemoryGovernanceRequestStore(), keys: createInMemorySubjectKeyStore() } })
  registerGovernanceStoreContract(() => stores)
})
