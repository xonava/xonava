import { describe, expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { outboxProvenanceColumn } from "../outbox"

describe("framework-owned outbox provenance column", () => {
  const provenance = { format: "framework.authority-provenance", formatVersion: 1 }
  it("writes nothing when the table has no provenance column", () => {
    expect(outboxProvenanceColumn({ id: {} }, { provenance })).toEqual({})
    expect(outboxProvenanceColumn({ id: {} }, { kind: "internal" })).toEqual({})
  })
  it("writes JSON for JSON columns and a string for text columns", () => {
    expect(outboxProvenanceColumn({ provenance: { dataType: "json" } }, { provenance })).toEqual({ provenance })
    expect(outboxProvenanceColumn({ provenance: { dataType: "string" } }, { kind: "durable", provenance })).toEqual({ provenance: JSON.stringify(provenance) })
  })
  it("writes null only for an explicitly internal record", () => {
    expect(outboxProvenanceColumn({ provenance: { dataType: "json" } }, { kind: "internal" })).toEqual({ provenance: null })
  })
  it("rejects an unclassified record without provenance, with or without a column", () => {
    for (const columns of [{ provenance: { dataType: "json" } }, { id: {} }]) {
      expect(() => outboxProvenanceColumn(columns, {})).toThrow(ConfigurationError)
      expect(() => outboxProvenanceColumn(columns, { kind: "durable", provenance: null })).toThrow(/requires authority provenance/)
    }
  })
  it("rejects an internal record that carries provenance", () => {
    expect(() => outboxProvenanceColumn({ provenance: { dataType: "json" } }, { kind: "internal", provenance })).toThrow(/must not carry/)
  })
})
