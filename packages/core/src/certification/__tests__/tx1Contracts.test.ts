import { describe, expect, it } from "vitest"
import { assertStreamingReadOptions, type CapabilityClaim } from "../../persistence"

describe("TX1 persistence capability contracts", () => {
  it("no longer exports the string-evidence gate or accepts evidence on a claim", async () => {
    const persistence = await import("../../persistence")
    expect("requireProvenPersistenceCapability" in persistence).toBe(false)
    // @ts-expect-error a claim is a declaration only; `evidence` was removed in 0.5.0
    const claim: CapabilityClaim = { status: "proven", evidence: "tx1/pg-stream.json" }
    expect(claim.status).toBe("proven")
  })

  it("requires bounded, cancellable streaming", () => {
    const signal = new AbortController().signal
    expect(() => assertStreamingReadOptions({ batchSize: 0, signal, deadline: new Date(Date.now() + 1000) })).toThrow(/batchSize/)
    expect(() => assertStreamingReadOptions({ batchSize: 10, signal, deadline: new Date(Date.now() - 1) })).toThrow(/deadline/)
    expect(() => assertStreamingReadOptions({ batchSize: 10, signal, deadline: new Date(Date.now() + 1000) })).not.toThrow()
  })

  it("fails an already-aborted stream before adapter execution", () => {
    const controller = new AbortController(); controller.abort(new Error("cancelled"))
    expect(() => assertStreamingReadOptions({ batchSize: 10, signal: controller.signal, deadline: new Date(Date.now() + 1000) })).toThrow(/cancelled/)
  })
})
