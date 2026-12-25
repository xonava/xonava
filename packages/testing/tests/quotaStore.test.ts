import { createInMemoryQuotaStore, runQuotaStoreContractTests } from "@xonava/testing"

const store = createInMemoryQuotaStore()
runQuotaStoreContractTests({ name: "in-memory", create: () => store })
