/**
 * Child process of the reserve/start crash suites (bundled by jobReserveStartHarness.ts): claims the one due job through the
 * real job store of the given database, optionally starts it, reports the claim token and then hangs until it is killed with
 * SIGKILL. Nothing is released, completed or flushed: what the database holds afterwards is exactly what a crashed worker leaves.
 */
import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { jobFence } from "../src/fence-fixtures"
import { asyncD1Binding, ASYNC_D1_WORKER_SCRIPT } from "../integration/d1/asyncD1.js"
import { createD1ReserveStartStore } from "../integration/d1/reserveStartFixture.js"
import { openMySqlReserveStartFixture } from "../integration/mysql/reserveStartFixture.js"
import { openPgReserveStartFixture } from "../integration/pg/reserveStartFixture.js"
import type { JobStore } from "@xonava/core/execution"

const [dialect, phase, workerId, leaseMs, persistPath = ""] = process.argv.slice(2)
if (!dialect || !phase || !workerId || !leaseMs) throw new Error("worker requires dialect, phase, worker id and lease duration")

async function openStore(): Promise<JobStore> {
  if (dialect === "pg") return openPgReserveStartFixture("required").store
  if (dialect === "mysql") return openMySqlReserveStartFixture("required").store
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: ASYNC_D1_WORKER_SCRIPT, compatibilityDate: "2025-09-01", d1Databases: { DB: "framework-certification" }, resourcePersistencePath: persistPath }))
  return createD1ReserveStartStore(asyncD1Binding(mf), "required")
}

const store = await openStore()
const [reserved] = await store.claimDue({ requester: { scope: "system" }, workerId, leaseDurationMs: Number(leaseMs), limit: 1 })
if (!reserved?.claimToken) throw new Error("worker found no job to claim")
process.stdout.write(`RESERVED:${reserved.claimToken}\n`)
if (phase === "start") {
  const started = await store.start!({ jobId: reserved.id, fence: jobFence(reserved.id, workerId, reserved.claimToken)})
  if (!started.applied) throw new Error(`worker could not start its reservation: ${String(started.reason)}`)
  process.stdout.write(`STARTED:${reserved.claimToken}\n`)
}
process.stdout.write("HOLDING\n")
await new Promise(() => { setInterval(() => undefined, 60_000) })
