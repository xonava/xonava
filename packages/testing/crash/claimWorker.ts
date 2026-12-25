/**
 * Child process of integration/libsql/processes.integration.test.ts: opens its own connection to the shared database file, waits for
 * the go signal, then claims jobs one at a time until none is left. For each claim it writes two rows in one batch.
 */
import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { RetryablePersistenceError } from "@xonava/core/domain"
import { classifyPersistenceFailure } from "../../adapters/src/drizzle-shared/errors"
import { asyncD1Binding, ASYNC_D1_WORKER_SCRIPT } from "../integration/d1/asyncD1.js"
import { createD1ReserveStartStore } from "../integration/d1/reserveStartFixture.js"

const [workerId, persistPath] = process.argv.slice(2)
if (!workerId || !persistPath) throw new Error("worker requires a worker id and the database directory")
const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: ASYNC_D1_WORKER_SCRIPT, compatibilityDate: "2025-09-01", d1Databases: { DB: "framework-certification" }, resourcePersistencePath: persistPath }))
const db = asyncD1Binding(mf)
const store = createD1ReserveStartStore(db, "required")

/** A lock that another process holds past the busy timeout is the one failure to repeat; the store and the driver must name it so. */
async function whenNotBusy<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try { return await work() } catch (error) {
      const busy = error instanceof RetryablePersistenceError || classifyPersistenceFailure(error, "d1") === "lock_timeout"
      if (!busy || attempt === 50) throw error
      await new Promise((resolve) => setTimeout(resolve, 5 * attempt))
    }
  }
}

process.stdout.write("READY\n")
await new Promise((resolve) => process.stdin.once("data", resolve))
for (;;) {
  const [job] = await whenNotBusy(() => store.claimDue({ requester: { scope: "system" }, workerId, leaseDurationMs: 600_000, limit: 1 }))
  if (job === undefined) break
  await whenNotBusy(() => db.batch([
    db.prepare("INSERT INTO claims (job_id, worker_id) VALUES (?, ?)").bind(job.id, workerId),
    db.prepare("UPDATE claim_total SET n = n + 1").bind(),
  ]))
}
await mf.dispose()
process.stdout.write("DONE\n")
process.exit(0)
