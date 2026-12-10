import { describe, expect, it, vi } from "vitest"
import { createExecutionDeadline } from "@xonava/core/operation"
import { assertDatasourceReadCapabilities } from "@xonava/core/persistence"
import { createPgReplicationLagPort, pgDatasourceCapabilities } from "../pgReadSource"

const port = (result: unknown, clock = () => 7) => {
  const execute = vi.fn(async () => result)
  return { execute, lag: createPgReplicationLagPort({ execute } as never, clock) }
}

describe("PostgreSQL replication lag port", () => {
  it("reports the server-side lag in milliseconds, stamped by the injected clock", async () => {
    expect(await port({ rows: [{ lag_ms: "1500.5" }] }).lag.readLag()).toEqual({ kind: "lag", lagMs: 1500.5, observedAtMs: 7 })
    expect(await port({ rows: [{ lag_ms: 0 }] }).lag.readLag()).toEqual({ kind: "lag", lagMs: 0, observedAtMs: 7 })
    expect(await port([{ lag_ms: 3 }]).lag.readLag()).toEqual({ kind: "lag", lagMs: 3, observedAtMs: 7 })
  })
  it("reports unknown for a replica that replayed nothing, a negative or non-numeric figure, or an empty result", async () => {
    for (const result of [{ rows: [{ lag_ms: null }] }, { rows: [{}] }, { rows: [{ lag_ms: -1 }] }, { rows: [{ lag_ms: "soon" }] }, { rows: [] }, {}, [], null, undefined]) {
      expect(await port(result).lag.readLag(), JSON.stringify(result)).toEqual({ kind: "unknown" })
    }
  })
  it("measures on the server with one statement that treats a primary as in sync", async () => {
    const { execute, lag } = port({ rows: [{ lag_ms: 0 }] })
    await lag.readLag()
    expect(execute).toHaveBeenCalledTimes(1)
    const text = JSON.stringify(execute.mock.calls[0])
    expect(text).toContain("pg_is_in_recovery()")
    expect(text).toContain("pg_last_xact_replay_timestamp()")
  })
  it("fails before the I/O when the io is aborted or expired, and forwards a live one", async () => {
    const controller = new AbortController()
    controller.abort()
    const { execute, lag } = port({ rows: [{ lag_ms: 0 }] }, Date.now)
    await expect(lag.readLag({ signal: controller.signal })).rejects.toBeInstanceOf(Error)
    await expect(lag.readLag({ deadline: createExecutionDeadline(new Date(Date.now() - 1000)) })).rejects.toBeInstanceOf(Error)
    expect(execute).not.toHaveBeenCalled()
    await lag.readLag({ deadline: createExecutionDeadline(new Date(Date.now() + 60_000)) })
    expect(execute).toHaveBeenCalledTimes(1)
  })
  it("is frozen", () => {
    expect(Object.isFrozen(port({}).lag)).toBe(true)
  })
})

describe("pgDatasourceCapabilities", () => {
  it("a primary proves every class including transaction, and passes core validation", () => {
    expect(pgDatasourceCapabilities()).toEqual({ readConsistency: ["strong", "session", "eventual", "bounded-stale", "transaction"], topology: "primary", writable: true, localTransactions: true })
    expect(assertDatasourceReadCapabilities(pgDatasourceCapabilities(), undefined)).toBe("primary")
  })
  it("a replica proves eventual and bounded-stale only, read-only, and needs a lag port", () => {
    expect(pgDatasourceCapabilities({ replica: true })).toEqual({ readConsistency: ["eventual", "bounded-stale"], topology: "replica", writable: false, localTransactions: false })
    expect(pgDatasourceCapabilities({ replica: false }).topology).toBe("primary")
    expect(assertDatasourceReadCapabilities(pgDatasourceCapabilities({ replica: true }), port({}).lag)).toBe("replica")
    expect(() => assertDatasourceReadCapabilities(pgDatasourceCapabilities({ replica: true }), undefined)).toThrow(/lag port/)
  })
})
