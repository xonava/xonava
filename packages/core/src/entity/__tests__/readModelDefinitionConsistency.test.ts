import { describe, expect, it } from "vitest"
import { defineReadModelDefinition } from "../readModelDefinition"
import { ReadConsistencyUnprovableError } from "../../query/readConsistency"

const primary = { source: "primary", capabilities: { readConsistency: ["strong", "eventual", "bounded-stale", "transaction"] as const, writable: true, localTransactions: true } }
const replica = { source: "replica", capabilities: { readConsistency: ["eventual", "bounded-stale"] as const, writable: false, localTransactions: false } }
describe("read model read consistency declaration", () => {
  it("adds nothing when `read` is omitted, and does not check the sources (existing definitions keep loading unchanged)", () => {
    expect(defineReadModelDefinition({ key: "a" })).not.toHaveProperty("read")
    const eventualOnly = { source: "r", capabilities: { readConsistency: ["eventual"] as const, writable: false, localTransactions: false } }
    expect(defineReadModelDefinition({ key: "a", sources: [eventualOnly] })).not.toHaveProperty("read")
  })
  it("declares no per-read class for a multi-source model that omits it", () => {
    expect(defineReadModelDefinition({ key: "a", sources: [primary, replica], consistency: { kind: "eventual" } }).read).toBeUndefined()
  })
  it("normalizes and proves a declared class", () => {
    expect(defineReadModelDefinition({ key: "a", sources: [primary, replica], consistency: { kind: "eventual" }, read: { class: "bounded-stale", maxLagMs: 50, fallbackToPrimary: true } }).read).toEqual({ class: "bounded-stale", maxLagMs: 50, fallbackToPrimary: true })
    expect(defineReadModelDefinition({ key: "a", sources: [primary], read: "transaction" }).read?.class).toBe("transaction")
    expect(defineReadModelDefinition({ key: "a", sources: [replica], read: "eventual" }).read?.class).toBe("eventual")
  })
  it("fails closed when no source can prove the declared class", () => {
    const refuse = (definition: Parameters<typeof defineReadModelDefinition>[0]) => { try { defineReadModelDefinition(definition) } catch (error) { return error } return undefined }
    expect(refuse({ key: "a", sources: [replica], read: "strong" })).toMatchObject({ reason: "source-not-proven", message: expect.stringContaining("no source of read model 'a' proves it") })
    expect(refuse({ key: "a", sources: [replica], read: "transaction" })).toBeInstanceOf(ReadConsistencyUnprovableError)
    expect(refuse({ key: "a", sources: [replica], read: "session" })).toBeInstanceOf(ReadConsistencyUnprovableError)
    expect(refuse({ key: "a", sources: [{ ...primary, capabilities: { ...primary.capabilities, localTransactions: false } }], read: "transaction" })).toBeInstanceOf(Error)
    expect(refuse({ key: "a", sources: [{ ...primary, capabilities: { ...primary.capabilities, readConsistency: ["strong"] } }], read: { class: "bounded-stale", maxLagMs: 1 } })).toBeInstanceOf(ReadConsistencyUnprovableError)
    expect(refuse({ key: "a", sources: [primary], read: "bounded-stale" as never })).toMatchObject({ message: expect.stringContaining("Read consistency declaration refused: it is neither a known class nor a well-formed bounded-stale object") })
  })
})
