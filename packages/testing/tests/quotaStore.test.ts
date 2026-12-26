import { createInMemoryQuotaStore, runQuotaStoreContractTests } from "../src/index.js"

const store = createInMemoryQuotaStore()
runQuotaStoreContractTests({ name: "in-memory", create: () => store })
