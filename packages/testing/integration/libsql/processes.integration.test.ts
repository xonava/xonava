import { spawn } from "node:child_process"
import { describe, expect, it } from "vitest"
import { bundleWorker } from "../../crash/jobReserveStartHarness.js"
import { temporaryD1Fixture } from "../d1/database.js"
import { createD1ReserveStartStore, RESERVE_START_D1_SCHEMA } from "../d1/reserveStartFixture.js"

const PROCESSES = 4
const JOBS = 80

/**
 * The local libSQL client is synchronous inside one process, so two clients of one process never really overlap. Here several
 * processes write one database file at once, which is where SQLite's own locking decides.
 */
describe("libSQL: several processes on one database file", () => {
  it("claims every job exactly once, and commits each batch whole", async () => {
    const fixture = await temporaryD1Fixture()
    try {
      for (const statement of [...RESERVE_START_D1_SCHEMA, "CREATE TABLE claims (job_id TEXT NOT NULL, worker_id TEXT NOT NULL)", "CREATE TABLE claim_total (n INTEGER NOT NULL)", "INSERT INTO claim_total VALUES (0)"]) await fixture.db.exec(statement)
      const store = createD1ReserveStartStore(fixture.db, "required")
      for (let i = 0; i < JOBS; i += 1) await store.enqueue({ requester: { scope: "system" }, job: { executionScope: { kind: "system", systemKey: "framework" }, jobType: "shared", jobVersion: 1, payload: { i } } })

      const script = await bundleWorker("claimWorker")
      const children = Array.from({ length: PROCESSES }, (_, i) => spawn(process.execPath, [script, `w${i}`, fixture.persistPath!], { stdio: ["pipe", "pipe", "pipe"] }))
      const finished = children.map((child) => new Promise<void>((resolve, reject) => {
        let errors = ""
        child.stderr.on("data", (chunk) => { errors += String(chunk) })
        child.on("error", reject)
        child.on("exit", (code) => { if (code === 0) resolve(); else reject(new Error(errors || `worker exited ${String(code)}`)) })
      }))
      await Promise.race([Promise.all(children.map((child) => new Promise((resolve) => child.stdout.once("data", resolve)))), Promise.all(finished)])
      for (const child of children) child.stdin.write("go\n")
      await Promise.all(finished)

      const claims = ((await fixture.db.prepare("SELECT job_id, worker_id FROM claims").all()).results) as { job_id: string; worker_id: string }[]
      expect(claims).toHaveLength(JOBS)
      expect(new Set(claims.map((claim) => claim.job_id)).size).toBe(JOBS)
      expect(new Set(claims.map((claim) => claim.worker_id)).size, "the processes really worked at the same time").toBeGreaterThan(1)
      expect(await fixture.db.prepare("SELECT n FROM claim_total").first("n")).toBe(JOBS)
      const unowned = await fixture.db.prepare("SELECT COUNT(*) AS n FROM rs_jobs j WHERE NOT EXISTS (SELECT 1 FROM claims c WHERE c.job_id = j.id AND c.worker_id = j.lease_owner)").first("n")
      expect(unowned, "the job row names the process that recorded the claim").toBe(0)
    } finally {
      await fixture.close()
      await fixture.cleanup()
    }
  })
})
