import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../../domain/errors"
import { encodeExecutionScopeId } from "../../../domain/executionScope"
import type { DurableAuthorityProvenanceV1 } from "../../../domain"
import {
  assertOutboxRecordClassified, createDurableOutboxRecord, createInternalOutboxRecord, isInternalOutboxRecord,
  normalizeOutboxRecord, type NewDurableOutboxRecord, type NewInternalOutboxRecord, type ClassifiedNewOutboxRecord, type OutboxRecord,
} from "../outbox"
import { createEnvelopeFromOutboxRecord } from "../outboxEnvelope"

const scope = { kind: "tenant", tenantId: "t1" } as const
const scopeId = encodeExecutionScopeId(scope)
const provenance = { format: "framework.authority-provenance", formatVersion: 1, actor: { id: "u1", kind: "human", authentication: { kind: "authenticated", method: "test", authenticatedAt: "2026-01-01T00:00:00.000Z" } }, subject: { id: "u1", kind: "human", authentication: { kind: "authenticated", method: "test", authenticatedAt: "2026-01-01T00:00:00.000Z" } }, source: { kind: "route", routeKey: "invoice.create" }, target: { scope, scopeId }, grantId: "g1", purpose: "create", reason: "request", delegationChain: [], policy: { policyKey: "p1", policyVersion: 1, policyDigest: "d", evaluatedAt: "2026-01-01T00:00:00.000Z", authorizationModel: "snapshot" }, issuedAt: "2026-01-01T00:00:00.000Z", correlationId: "c1" }
const durableProvenance = provenance as unknown as DurableAuthorityProvenanceV1
const defaults = { id: "generated", occurredAt: new Date("2026-09-18T00:00:00Z") }

const common = { type: "invoice.created", version: 1, scope, scopeId, aggregateType: "invoice", aggregateId: "i1", payload: { id: "i1" }, idempotencyKey: "k1", producer: { service: "billing" }, correlationId: "c1" }
const messageOf = (run: () => unknown): string => {
  try { run() } catch (error) { return error instanceof ConfigurationError ? error.message : `unexpected ${String(error)}` }
  return "did not throw"
}

describe("outbox record types", () => {
  it("does not type-check a durable record without provenance", () => {
    // @ts-expect-error a durable outbox record requires provenance
    const missing: NewDurableOutboxRecord = { ...common }
    // @ts-expect-error an unclassified record (no provenance, no kind) is not a ClassifiedNewOutboxRecord
    const unclassified: ClassifiedNewOutboxRecord = { ...common }
    // @ts-expect-error an internal record cannot carry provenance
    const mixed: NewInternalOutboxRecord = { ...common, kind: "internal", provenance: durableProvenance }
    // @ts-expect-error a stored OutboxRecord is classified too
    const stored: OutboxRecord = { ...common, id: "m1", occurredAt: new Date(0) }
    expect([missing, unclassified, mixed, stored]).toHaveLength(4)
  })

  it("type-checks well-formed durable and internal records", () => {
    const durable: NewDurableOutboxRecord = { ...common, provenance: durableProvenance }
    const internal: NewInternalOutboxRecord = { ...common, kind: "internal" }
    expect([durable.kind, internal.kind]).toEqual([undefined, "internal"])
  })
})

describe("durable outbox record construction", () => {
  it("builds a durable record with valid provenance", () => {
    const record = createDurableOutboxRecord({ ...common, provenance: durableProvenance })
    expect(record).toMatchObject({ kind: "durable", provenance: durableProvenance, type: "invoice.created" })
    expect(isInternalOutboxRecord(record)).toBe(false)
  })

  it("throws a ConfigurationError at construction when provenance is missing", () => {
    for (const bad of [undefined, null, "provenance"]) {
      expect(messageOf(() => createDurableOutboxRecord({ ...common, provenance: bad as never }))).toBe(
        "A durable outbox record requires authority provenance; mark framework-internal records with kind \"internal\"",
      )
    }
  })

  it("throws a ConfigurationError at construction when provenance is invalid", () => {
    expect(messageOf(() => createDurableOutboxRecord({ ...common, provenance: { ...provenance, grantId: " " } as never }))).toBe("durable authority grantId must be non-empty")
    expect(messageOf(() => createDurableOutboxRecord({ ...common, provenance: { ...provenance, formatVersion: 2 } as never }))).toBe("Authority provenance refused: it is not in the durable format, so it cannot be trusted. Fix: issue the provenance from a trusted operation.")
  })

  it("rejects a scope identity mismatch at construction", () => {
    expect(messageOf(() => createDurableOutboxRecord({ ...common, scopeId: encodeExecutionScopeId({ kind: "tenant", tenantId: "other" }), provenance: durableProvenance }))).toBe("Outbox record refused: its scope identity does not match its scope, so it may have been altered. Fix: build the record from the request context.")
  })
})

describe("internal outbox record construction", () => {
  it("builds an internal record without provenance", () => {
    const record = createInternalOutboxRecord(common)
    expect(record.kind).toBe("internal")
    expect(record).not.toHaveProperty("provenance")
    expect(isInternalOutboxRecord(record)).toBe(true)
  })

  it("rejects provenance on an internal record, at runtime too", () => {
    expect(messageOf(() => createInternalOutboxRecord({ ...common, provenance: durableProvenance } as never))).toBe("An internal outbox record must not carry authority provenance")
  })

  it("rejects a scope identity mismatch at construction", () => {
    expect(messageOf(() => createInternalOutboxRecord({ ...common, scopeId: encodeExecutionScopeId({ kind: "tenant", tenantId: "other" }) }))).toBe("Outbox record refused: its scope identity does not match its scope, so it may have been altered. Fix: build the record from the request context.")
  })

  it("can never be rebuilt into a publishable envelope", () => {
    const stored = normalizeOutboxRecord(createInternalOutboxRecord(common), defaults)
    expect(messageOf(() => createEnvelopeFromOutboxRecord(stored))).toBe("An internal outbox record cannot be published as an event envelope, because internal records carry no authority. Fix: stage a durable record with provenance for events that leave the service.")
  })
})

describe("classification and normalization", () => {
  it("rejects an unclassified record instead of treating it as durable", () => {
    expect(messageOf(() => assertOutboxRecordClassified({ ...common } as never))).toMatch(/requires authority provenance/)
    expect(messageOf(() => normalizeOutboxRecord({ ...common } as never, defaults))).toMatch(/requires authority provenance/)
  })

  it("rejects an unknown kind", () => {
    expect(messageOf(() => assertOutboxRecordClassified({ ...common, kind: "other" } as never))).toBe("outbox record kind must be \"durable\" or \"internal\"")
  })

  it("accepts a kind-less record that carries valid provenance as durable", () => {
    const stored = normalizeOutboxRecord({ ...common, provenance: durableProvenance }, defaults)
    expect(stored).toMatchObject(defaults)
    expect(isInternalOutboxRecord(stored)).toBe(false)
  })

  it("normalizes internal records and keeps explicit id and time", () => {
    const occurredAt = new Date("2026-01-01T00:00:00Z")
    expect(normalizeOutboxRecord(createInternalOutboxRecord({ ...common, id: "given", occurredAt }), defaults)).toMatchObject({ kind: "internal", id: "given", occurredAt })
  })
})

describe("durable publication", () => {
  it("rebuilds the envelope from a stored durable record", () => {
    const stored = normalizeOutboxRecord(createDurableOutboxRecord({ ...common, provenance: durableProvenance }), { id: "m1", occurredAt: new Date("2026-09-11T00:00:00.000Z") })
    expect(createEnvelopeFromOutboxRecord(stored)).toMatchObject({ messageId: "m1", eventType: "invoice.created", provenance: durableProvenance })
  })

  it("keeps the publication-time provenance check as defence in depth", () => {
    const stored = { ...normalizeOutboxRecord(createDurableOutboxRecord({ ...common, provenance: durableProvenance }), defaults), provenance: undefined } as unknown as OutboxRecord
    expect(messageOf(() => createEnvelopeFromOutboxRecord(stored))).toMatch(/no authority provenance/)
  })
})
