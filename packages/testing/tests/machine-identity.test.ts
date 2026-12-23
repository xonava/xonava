import { describe, expect, it } from "vitest"
import { createMachineIdentity } from "@xonava/core/machine-identity"
import { createOperationServices } from "@xonava/core/operation"
import { createInMemoryMachineIdentityStore, machineIdentityRequest, runMachineIdentityContractTests } from "../src/index.js"

let store = createInMemoryMachineIdentityStore()
runMachineIdentityContractTests("in-memory", {
  store: () => store,
  reset: async () => { store = createInMemoryMachineIdentityStore() },
  dump: async () => [store.provider.rows("xonavaServiceAccount"), store.provider.rows("xonavaApiKey"), store.provider.rows("xonavaMachineClaim"), store.provider.committed()],
})
