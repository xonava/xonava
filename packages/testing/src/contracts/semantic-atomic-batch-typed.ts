import { beforeEach, describe, expect, it } from "vitest"
import { ConflictError, Predicate, TenantScopeViolationError } from "@xonava/core/domain"
import {
  auditCommand,
  cacheGenerationCommand,
  createTenantScopedPersistenceProvider,
  deleteCommand,
  insertCommand,
  updateCommand,
  type AtomicBatchCommand,
  type SemanticAtomicBatchProvider,
} from "@xonava/core/persistence"

type Row = Record<string, unknown>

/**
 * The entity of the real-database cases: tenant-scoped and versioned, with one column of every value kind a command can
 * carry (text, timestamp, 64-bit integer, JSON, nullable text, bytes).
 */
export const SEMANTIC_BATCH_TYPED_ENTITY = {
  name: "semantic_batch_typed_rows",
  primaryKey: "id",
  versionField: "version",
  tenantField: "tenantId",
  fields: ["id", "tenantId", "label", "bornAt", "big", "doc", "note", "blob", "version"],
} as const

/** The same entity without a tenant column: a global entity, which a tenant-scoped provider must refuse. */
const GLOBAL_ENTITY = { ...SEMANTIC_BATCH_TYPED_ENTITY, tenantField: undefined } as unknown as typeof SEMANTIC_BATCH_TYPED_ENTITY

export interface SemanticAtomicBatchTypedHarness {
  /** The provider outside any transaction, as an adapter hands it out. */
  readonly provider: SemanticAtomicBatchProvider
  /** Replaces the table contents with exactly these rows. */
  seed(rows: readonly Row[]): Promise<void>
  /**
   * The committed rows ordered by `id`, read through the adapter's own repository so the value mapping under test is the
   * one applications see: `bornAt` a Date, `big` a bigint, `doc` the JSON value, `blob` a Uint8Array.
   */
  readRows(): Promise<Row[]>
  /** Optional: ids of committed audit records. */
  readAuditIds?(): Promise<string[]>
}

export interface SemanticAtomicBatchTypedOptions {
  createHarness: () => SemanticAtomicBatchTypedHarness | Promise<SemanticAtomicBatchTypedHarness>
  /** Which value kinds the dialect can carry. Everything else is always exercised. */
  supports?: { bigint?: boolean; bytes?: boolean }
  /** Set to `false` for a provider configured without cache-generation support. */
  cacheGeneration?: boolean
  /** The 64-bit value to round-trip. Defaults to the largest signed 64-bit integer. */
  bigValue?: bigint
}

const entity = SEMANTIC_BATCH_TYPED_ENTITY
const A = "tenant-a"
const B = "tenant-b"
const base = (id: string, tenantId = A, extra: Row = {}): Row => ({ id, tenantId, label: "seed", bornAt: null, big: null, doc: null, note: null, blob: null, version: 1, ...extra })
const byId = (rows: Row[]): Row[] => [...rows].sort((left, right) => String(left.id).localeCompare(String(right.id)))
const audit = (id: string, tenantId: string | null = null) => auditCommand({
  id, occurredAt: new Date("2026-01-01T00:00:00.000Z"), action: "contract.write", resourceType: "row", resourceId: "r", tenantId,
  actor: { id: "u1", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-01-01T00:00:00.000Z" } },
  oldValue: null, newValue: null,
})

/** Comparable form of a row: bigint as text, bytes as numbers, dates as ISO text. */
function plain(row: Row): Row {
  const out: Row = {}
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Date) out[key] = value.toISOString()
    else if (typeof value === "bigint") out[key] = `${value}n`
    else if (value instanceof Uint8Array) out[key] = Array.from(value)
    else out[key] = value
  }
  return out
}

/**
 * Cases a real database needs beyond `runSemanticAtomicBatchContractTests`: value mapping per column type, a version that
 * advances through a chain of commands in one batch, a conditional miss rolling back a mixed command list, and tenant
 * isolation through a tenant-scoped provider.
 */
export function runSemanticAtomicBatchTypedTests(label: string, options: SemanticAtomicBatchTypedOptions): void {
  const big = options.supports?.bigint === false ? undefined : (options.bigValue ?? 9_223_372_036_854_775_807n)
  const bytes = options.supports?.bytes === false ? undefined : new Uint8Array([0, 1, 2, 254, 255])
  describe(`Semantic atomic batch typed contract: ${label}`, { concurrent: false }, () => {
    let harness: SemanticAtomicBatchTypedHarness
    const run = (commands: readonly AtomicBatchCommand[]) => harness.provider.executeSemanticAtomicBatch(commands)
    const scoped = (tenantId: string) => createTenantScopedPersistenceProvider(harness.provider, tenantId) as unknown as SemanticAtomicBatchProvider

    beforeEach(async () => {
      harness = await options.createHarness()
      await harness.seed([base("a"), base("b", A), base("t", B, { label: "theirs" })])
    })

    it("maps Date, 64-bit integers, JSON, null and bytes on insert", async () => {
      const bornAt = new Date("2026-03-04T05:06:07.123Z")
      const doc = { nested: { list: [1, "two", null, true], text: "quo\"te é \u{1F600}" }, n: 1.5 }
      await run([insertCommand({ entity, values: {
        id: "typed", tenantId: A, label: "typed", bornAt, doc, note: null,
        ...(big !== undefined ? { big } : {}), ...(bytes !== undefined ? { blob: bytes } : {}),
      } })])
      const row = (await harness.readRows()).find((candidate) => candidate.id === "typed")!
      expect(plain(row)).toEqual(plain({
        id: "typed", tenantId: A, label: "typed", bornAt, big: big ?? null, doc, note: null, blob: bytes ?? null, version: 1,
      }))
    })

    it("maps the same kinds on update, including setting a value back to null", async () => {
      const bornAt = new Date("2026-05-06T07:08:09.456Z")
      await run([updateCommand({ entity, id: "a", values: {
        bornAt, doc: { k: [1, 2, 3] }, note: "set",
        ...(big !== undefined ? { big } : {}), ...(bytes !== undefined ? { blob: bytes } : {}),
      } })])
      expect(plain(byId(await harness.readRows())[0]!)).toEqual(plain(base("a", A, { bornAt, big: big ?? null, doc: { k: [1, 2, 3] }, note: "set", blob: bytes ?? null, version: 2 })))
      await run([updateCommand({ entity, id: "a", expectedVersion: 2, values: { bornAt: null, doc: null, note: null, big: null, blob: null } })])
      expect(plain(byId(await harness.readRows())[0]!)).toEqual(plain(base("a", A, { version: 3 })))
    })

    it("treats a string that looks like a number or a date as text", async () => {
      await run([updateCommand({ entity, id: "a", values: { label: "2026-01-01T00:00:00.000Z", note: "00123" } })])
      const row = byId(await harness.readRows())[0]!
      expect(row.label).toBe("2026-01-01T00:00:00.000Z")
      expect(row.note).toBe("00123")
    })

    it("advances the version once per update through a chain of commands in one batch", async () => {
      const results = await run([
        updateCommand({ entity, id: "a", expectedVersion: 1, values: { label: "one" } }),
        updateCommand({ entity, id: "a", expectedVersion: 2, values: { label: "two" } }),
        updateCommand({ entity, id: "a", expectedVersion: 3, values: { label: "three" } }),
      ])
      expect(results.map((result) => result.result)).toEqual([{ affectedRows: 1 }, { affectedRows: 1 }, { affectedRows: 1 }])
      expect(byId(await harness.readRows())[0]).toMatchObject({ id: "a", label: "three", version: 4 })
    })

    it("applies a later command to a row an earlier command of the same batch inserted", async () => {
      await run([
        insertCommand({ entity, values: { id: "n", tenantId: A, label: "new" } }),
        updateCommand({ entity, id: "n", expectedVersion: 1, values: { label: "renamed" } }),
      ])
      expect(await harness.readRows()).toContainEqual(expect.objectContaining({ id: "n", label: "renamed", version: 2 }))
    })

    it("rolls back every command, audit and cache generation of a mixed batch when a conditional update misses", async () => {
      const before = await harness.readRows()
      const commands: AtomicBatchCommand[] = [
        insertCommand({ entity, values: { id: "n", tenantId: A, label: "new" } }),
        updateCommand({ entity, id: "a", values: { label: "touched" } }),
        deleteCommand({ entity, id: "b" }),
        audit("typed-audit-1"),
        ...(options.cacheGeneration === false ? [] : [cacheGenerationCommand("typed:tag")]),
        updateCommand({ entity, id: "t", expectedVersion: 1, condition: Predicate.eq("label", "not-this"), values: { label: "miss" } }),
      ]
      await expect(run(commands)).rejects.toBeInstanceOf(ConflictError)
      expect(await harness.readRows()).toEqual(before)
      if (harness.readAuditIds !== undefined) expect(await harness.readAuditIds()).not.toContain("typed-audit-1")
    })

    it("rolls back a mixed batch when the last command is a delete that misses", async () => {
      const before = await harness.readRows()
      await expect(run([
        updateCommand({ entity, id: "a", values: { label: "touched" } }),
        insertCommand({ entity, values: { id: "n", tenantId: A, label: "new" } }),
        deleteCommand({ entity, id: "b", expectedVersion: 42 }),
      ])).rejects.toBeInstanceOf(ConflictError)
      expect(await harness.readRows()).toEqual(before)
    })

    it("evaluates a compound condition in the database together with the id", async () => {
      await expect(run([updateCommand({ entity, id: "a", condition: Predicate.and(Predicate.eq("label", "seed"), Predicate.not(Predicate.eq("tenantId", B))), values: { label: "ok" } })])).resolves.toHaveLength(1)
      await expect(run([updateCommand({ entity, id: "a", condition: Predicate.or(Predicate.eq("label", "seed"), Predicate.eq("tenantId", B)), values: { label: "again" } })])).rejects.toBeInstanceOf(ConflictError)
      expect(byId(await harness.readRows())[0]).toMatchObject({ id: "a", label: "ok", version: 2 })
    })

    describe("tenant isolation", () => {
      it("runs a tenant's own commands and injects the tenant on insert", async () => {
        await scoped(A).executeSemanticAtomicBatch([
          insertCommand({ entity, values: { id: "n", label: "mine" } }),
          updateCommand({ entity, id: "a", values: { label: "changed" } }),
          deleteCommand({ entity, id: "b" }),
        ])
        expect(byId(await harness.readRows()).map((row) => [row.id, row.tenantId, row.label])).toEqual([["a", A, "changed"], ["n", A, "mine"], ["t", B, "theirs"]])
      })

      it("cannot update or delete another tenant's row, and the whole batch rolls back", async () => {
        const before = await harness.readRows()
        await expect(scoped(A).executeSemanticAtomicBatch([updateCommand({ entity, id: "a", values: { label: "first" } }), updateCommand({ entity, id: "t", values: { label: "stolen" } })])).rejects.toBeInstanceOf(ConflictError)
        await expect(scoped(A).executeSemanticAtomicBatch([deleteCommand({ entity, id: "t" })])).rejects.toBeInstanceOf(ConflictError)
        expect(await harness.readRows()).toEqual(before)
      })

      it("refuses another tenant's insert, a tenant move and a global entity before anything is written", async () => {
        const before = await harness.readRows()
        await expect(scoped(A).executeSemanticAtomicBatch([updateCommand({ entity, id: "a", values: { label: "x" } }), insertCommand({ entity, values: { id: "z", tenantId: B } })])).rejects.toBeInstanceOf(TenantScopeViolationError)
        await expect(scoped(A).executeSemanticAtomicBatch([updateCommand({ entity, id: "a", values: { tenantId: B } })])).rejects.toBeInstanceOf(TenantScopeViolationError)
        await expect(scoped(A).executeSemanticAtomicBatch([deleteCommand({ entity: GLOBAL_ENTITY, id: "a" })])).rejects.toBeInstanceOf(TenantScopeViolationError)
        expect(await harness.readRows()).toEqual(before)
      })

      it("refuses another tenant's audit record and cache tag", async () => {
        await expect(scoped(A).executeSemanticAtomicBatch([audit("x", B)])).rejects.toBeInstanceOf(TenantScopeViolationError)
        await expect(scoped(A).executeSemanticAtomicBatch([cacheGenerationCommand("global-tag")])).rejects.toBeInstanceOf(TenantScopeViolationError)
      })
    })
  })
}
