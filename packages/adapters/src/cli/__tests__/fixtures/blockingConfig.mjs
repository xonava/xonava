// @ts-nocheck
// A config module for the real-process CLI tests. Its operator resolver is the "action": it announces itself on stdout and then blocks
// until the CLI aborts it (the signal it was handed), so a test can send SIGINT at a known point. XONAVA_FIXTURE_MODE=stubborn makes
// the action ignore the abort after announcing it, which is what a second SIGINT has to cut short.
import { defineOperationsConfig } from "@xonava/core/admin"
import { createOperationContext } from "@xonava/core/operation"

const capabilities = {
  interactiveTransactions: true, atomicBatch: false, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false,
  persistentConnection: false, maxPageSize: 100, maxBindParams: 100, maxStatementBytes: 100_000,
}
const persistence = { dialect: "test", capabilities, repository: () => { throw new Error("unused") }, runInTransaction: async (work) => work(persistence) }
const environment = createOperationContext({
  persistence, runtimeCapabilities: { deferredExecution: false, cache: false },
  clock: { now: () => new Date("2030-01-01T00:00:00.000Z") }, idGenerator: (() => { let n = 0; return () => `id-${++n}` })(),
})

const unused = async () => { throw new Error("unused") }
const jobPorts = { store: { getById: unused, cancel: unused }, admin: { list: unused, requeue: unused } }

export default defineOperationsConfig({
  environment,
  jobs: { joinsOperationTransaction: false, bind: () => jobPorts },
  authorize: () => ({ allowed: false }),
  operator: async (request) => {
    request.signal.addEventListener("abort", () => { process.stdout.write("ABORT_SIGNAL_FIRED\n") }, { once: true })
    process.stdout.write("ACTION_READY\n")
    // Like a pool's open socket, a timer keeps the event loop (and so the process) alive while the action waits.
    const keepAlive = setInterval(() => {}, 1_000)
    if (process.env.XONAVA_FIXTURE_MODE === "stubborn") await new Promise(() => {})
    await new Promise((resolve) => request.signal.addEventListener("abort", resolve, { once: true }))
    clearInterval(keepAlive)
    throw new Error("the operator lookup was cancelled")
  },
})
