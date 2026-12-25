import { createInMemoryLiveBus } from "@xonava/core/live"
import { runLiveBusContractTests } from "../src/contracts/live-bus"

runLiveBusContractTests("in-memory", () => { const bus = createInMemoryLiveBus(); return { first: bus, second: bus } })
