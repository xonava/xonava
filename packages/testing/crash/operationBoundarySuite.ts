import { spawn } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { BOUNDARY_FAILPOINTS } from "./operationBoundaryScenario.mjs"

export interface BoundaryTarget {
  /** Database worker entry file name in this directory. */
  readonly worker: string
  /** First worker argument: connection URL, or the D1 persistence path. */
  open(): Promise<{ target: string; prefix: string; cleanup(): Promise<void> }>
}

type Mode = "setup" | "teardown" | "execute" | "probe" | "snapshot" | "expire-lease" | "recover"

/** Runs one worker process. An `execute` run is killed with SIGKILL the moment it reports its failpoint. */
async function runWorker(worker: string, target: string, prefix: string, mode: Mode, failpoint: string, key: string): Promise<string> {
  const entry = join(dirname(fileURLToPath(import.meta.url)), worker)
  const child = spawn(process.execPath, [entry, target, prefix, mode, failpoint, key], { stdio: ["ignore", "pipe", "pipe"] })
  return new Promise<string>((resolve, reject) => {
    let output = ""
    let errors = ""
    let killed = false
    child.stderr.on("data", (chunk) => { errors += String(chunk) })
    child.stdout.on("data", (chunk) => {
      output += String(chunk)
      if (mode === "execute" && output.includes(`FAILPOINT:${failpoint}`)) { killed = true; child.kill("SIGKILL") }
    })
    child.on("error", reject)
    child.on("exit", (code) => { if (killed || code === 0) resolve(output); else reject(new Error(errors || `worker exited ${code}`)) })
  })
}

interface Snapshot {
  records: number; audit: number; outbox: number; delivered: number; effects: string[]
  reservation: string; idempotency: { status: string; response: string | null } | null
}

/** What the spec (docs/spec/operation-ordering.md) says is durable when the process dies at each boundary. */
const EXPECTED: Record<string, { afterCrash: Omit<Snapshot, "idempotency"> & { status: string }; outcome: string; finalEffects: string[] }> = {
  "after-idempotency-reservation": { afterCrash: { records: 0, audit: 0, outbox: 0, delivered: 0, effects: [], reservation: "reserved-live", status: "reserved" }, outcome: "acquired", finalEffects: ["be", "ob"] },
  "after-mutation-before-commit": { afterCrash: { records: 0, audit: 0, outbox: 0, delivered: 0, effects: [], reservation: "reserved-live", status: "reserved" }, outcome: "acquired", finalEffects: ["be", "ob"] },
  // Best-effort post-commit work dies with the process; the outbox record is what survives.
  "after-commit-before-post-commit-effects": { afterCrash: { records: 1, audit: 1, outbox: 1, delivered: 0, effects: [], reservation: "committed", status: "committed" }, outcome: "business-committed", finalEffects: ["ob"] },
  "after-post-commit-effects-before-finalize": { afterCrash: { records: 1, audit: 1, outbox: 1, delivered: 0, effects: ["be"], reservation: "committed", status: "committed" }, outcome: "business-committed", finalEffects: ["be", "ob"] },
  "after-finalize-before-response": { afterCrash: { records: 1, audit: 1, outbox: 1, delivered: 0, effects: ["be"], reservation: "completed", status: "completed" }, outcome: "replay", finalEffects: ["be", "ob"] },
}

export function describeOperationBoundaryCrashes(title: string, target: BoundaryTarget): void {
  describe(title, () => {
    for (const failpoint of BOUNDARY_FAILPOINTS) {
      it(`recovers to the specified state after a kill at ${failpoint}`, async () => {
        const expected = EXPECTED[failpoint]!
        const { target: location, prefix, cleanup } = await target.open()
        const key = `boundary-${failpoint}`
        const run = (mode: Mode, point = failpoint) => runWorker(target.worker, location, prefix, mode, point, key)
        const snapshot = async (): Promise<Snapshot> => JSON.parse((await run("snapshot")).split("SNAPSHOT:")[1]!.split("\n")[0]!) as Snapshot
        try {
          await run("setup")
          await run("execute")

          // The state a restart finds must be exactly what the spec says is durable at this boundary.
          const crashed = await snapshot()
          const { status, ...durable } = expected.afterCrash
          expect(crashed).toMatchObject({ ...durable, idempotency: { status } })
          expect(await run("probe")).toContain(`CLASS:${expected.afterCrash.reservation}`)
          // A reservation that never committed blocks retries until its lease lapses, then a retry may run.
          if (expected.afterCrash.reservation === "reserved-live") {
            await run("expire-lease")
            expect(await run("probe")).toContain("CLASS:reserved-expired")
          }

          expect(await run("recover")).toContain(`OUTCOME:${expected.outcome}`)
          const recovered = await snapshot()
          // The mutation is applied exactly once, however often the client retries.
          expect(recovered).toMatchObject({ records: 1, audit: 1, outbox: 1, delivered: 1, reservation: "completed" })
          expect(recovered.effects).toEqual(expected.finalEffects)
          expect(recovered.idempotency?.status).toBe("completed")
          expect(JSON.parse(recovered.idempotency?.response ?? "null")).toEqual({ id: expect.stringMatching(/^r-/) })

          // A further retry replays and changes nothing.
          expect(await run("recover")).toContain("OUTCOME:replay")
          expect(await snapshot()).toEqual(recovered)
        } finally {
          await run("teardown").catch(() => undefined)
          await cleanup()
        }
      })
    }
  })
}
