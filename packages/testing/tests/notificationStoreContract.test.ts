import { createInMemoryNotificationStore, runNotificationStoreContractTests } from "../src/index"

runNotificationStoreContractTests({ name: "in-memory", create: () => createInMemoryNotificationStore() })
