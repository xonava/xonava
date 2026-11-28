import { beforeEach, describe, expect, it } from "vitest"
import { ConflictError, Predicate } from "@xonava/core/domain"
import {
  auditCommand,
  cacheGenerationCommand,
  deleteCommand,
  insertCommand,
  updateCommand,
  type AtomicBatchCommand,
  type SemanticAtomicBatchProvider,
} from "@xonava/core/persistence"

type Row = Record<string, unknown>

/** The entity every contract test writes: a versioned table with a primary key, a status and an owner. */
export const SEMANTIC_BATCH_CONTRACT_ENTITY = {
  name: "semantic_batch_contract_rows",
  primaryKey: "id",
  versionField: "version",
  fields: ["id", "status", "ownerId", "version"],
} as const

export interface SemanticAtomicBatchHarness {
  readonly provider: SemanticAtomicBatchProvider
  /** Replaces the table contents with exactly these rows. */
  seed(rows: readonly Row[]): Promise<void>
  /** The committed rows, ordered by `id`. */
  readRows(): Promise<Row[]>
  /** Optional: ids of committed audit records, to prove an audit command joins the same atomic unit. */
  readAuditIds?(): Promise<string[]>
}

export interface SemanticAtomicBatchContractOptions {
  createHarness: () => SemanticAtomicBatchHarness | Promise<SemanticAtomicBatchHarness>
  /** Set to `false` for a provider configured without cache-generation support. */
  cacheGeneration?: boolean
}

const entity = SEMANTIC_BATCH_CONTRACT_ENTITY
const sample = (id: string, extra: Row = {}): Row => ({ id, status: "open", ownerId: "u1", version: 1, ...extra })
const byId = (rows: Row[]): Row[] => [...rows].sort((a, b) => String(a.id).localeCompare(String(b.id)))
const audit = (id: string) => auditCommand({
  id, occurredAt: new Date("2026-01-01T00:00:00.000Z"), action: "contract.write", resourceType: "row", resourceId: "r", tenantId: null,
  actor: { id: "u1", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-01-01T00:00:00.000Z" } },
  oldValue: null, newValue: null,
})

/**
 * The semantic atomic-batch contract an adapter must pass. Every command is applied in order, all or nothing;
 * a conditional update or delete whose condition or expected version does not match fails the whole batch.
 */
export function runSemanticAtomicBatchContractTests(label: string, options: SemanticAtomicBatchContractOptions): void {
  describe(`Semantic atomic batch contract: ${label}`, { concurrent: false }, () => {
    let harness: SemanticAtomicBatchHarness
    const run = (commands: readonly AtomicBatchCommand[]) => harness.provider.executeSemanticAtomicBatch(commands)

    beforeEach(async () => {
      harness = await options.createHarness()
      await harness.seed([sample("a"), sample("b", { ownerId: "u2" })])
    })

    it("declares the capability", () => {
      expect(harness.provider.capabilities.semanticAtomicBatch).toBe(true)
    })

    it("applies insert, update and delete in order and returns one result per command, of the same kind", async () => {
      const results = await run([
        insertCommand({ entity, values: { id: "c", status: "new", ownerId: "u1", version: 1 } }),
        updateCommand({ entity, id: "a", values: { status: "done" } }),
        deleteCommand({ entity, id: "b" }),
      ])
      expect(results.map((result) => result.kind)).toEqual(["insert", "update", "delete"])
      expect(await harness.readRows()).toEqual(byId([sample("a", { status: "done", version: 2 }), sample("c", { status: "new" })]))
    })

    it("increments the version on update and matches an expectedVersion", async () => {
      await run([updateCommand({ entity, id: "a", expectedVersion: 1, values: { status: "x" } })])
      await run([updateCommand({ entity, id: "a", expectedVersion: 2, values: { status: "y" } })])
      expect(byId(await harness.readRows())[0]).toEqual(sample("a", { status: "y", version: 3 }))
    })

    it("fails the whole batch when an expectedVersion does not match, and rolls the earlier commands back", async () => {
      const before = await harness.readRows()
      await expect(run([
        insertCommand({ entity, values: { id: "c", status: "new", ownerId: "u1", version: 1 } }),
        updateCommand({ entity, id: "b", values: { status: "touched" } }),
        updateCommand({ entity, id: "a", expectedVersion: 7, values: { status: "stale" } }),
      ])).rejects.toBeInstanceOf(ConflictError)
      expect(await harness.readRows()).toEqual(before)
    })

    it("fails the whole batch when an update condition does not match", async () => {
      const before = await harness.readRows()
      await expect(run([
        deleteCommand({ entity, id: "a" }),
        updateCommand({ entity, id: "b", condition: Predicate.eq("ownerId", "someone-else"), values: { status: "x" } }),
      ])).rejects.toBeInstanceOf(ConflictError)
      expect(await harness.readRows()).toEqual(before)
    })

    it("applies an update whose condition matches", async () => {
      await run([updateCommand({ entity, id: "b", condition: Predicate.or(Predicate.eq("ownerId", "u2"), Predicate.eq("status", "never")), values: { status: "ok" } })])
      expect(byId(await harness.readRows())[1]).toEqual(sample("b", { ownerId: "u2", status: "ok", version: 2 }))
    })

    it("fails the whole batch when a delete condition or version does not match", async () => {
      const before = await harness.readRows()
      await expect(run([insertCommand({ entity, values: { id: "c", status: "new", ownerId: "u1", version: 1 } }), deleteCommand({ entity, id: "a", condition: Predicate.eq("status", "closed") })])).rejects.toBeInstanceOf(ConflictError)
      await expect(run([deleteCommand({ entity, id: "a", expectedVersion: 9 })])).rejects.toBeInstanceOf(ConflictError)
      expect(await harness.readRows()).toEqual(before)
    })

    it("fails the batch when the row does not exist", async () => {
      await expect(run([updateCommand({ entity, id: "missing", values: { status: "x" } })])).rejects.toBeInstanceOf(ConflictError)
      await expect(run([deleteCommand({ entity, id: "missing" })])).rejects.toBeInstanceOf(ConflictError)
    })

    it("fails the whole batch on a duplicate primary key", async () => {
      const before = await harness.readRows()
      await expect(run([updateCommand({ entity, id: "a", values: { status: "x" } }), insertCommand({ entity, values: { id: "b", status: "n", ownerId: "u1", version: 1 } })])).rejects.toThrow()
      expect(await harness.readRows()).toEqual(before)
    })

    it("refuses a hand-built command before anything is applied", async () => {
      const before = await harness.readRows()
      const forged = { version: 1, kind: "update", entity, id: "a", values: { status: "x", notAColumn: 1 } } as unknown as AtomicBatchCommand
      await expect(run([updateCommand({ entity, id: "b", values: { status: "y" } }), forged])).rejects.toThrow()
      expect(await harness.readRows()).toEqual(before)
    })

    it("commits an audit command atomically with the writes (when the harness can read audit ids)", async () => {
      if (harness.readAuditIds === undefined) return
      await run([updateCommand({ entity, id: "a", values: { status: "x" } }), audit("audit-1")])
      expect(await harness.readAuditIds()).toContain("audit-1")
      await expect(run([audit("audit-2"), updateCommand({ entity, id: "a", expectedVersion: 99, values: { status: "y" } })])).rejects.toBeInstanceOf(ConflictError)
      expect(await harness.readAuditIds()).not.toContain("audit-2")
    })

    it.skipIf(options.cacheGeneration === false)("accepts a cache generation command", async () => {
      const results = await run([updateCommand({ entity, id: "a", values: { status: "x" } }), cacheGenerationCommand("contract:tag")])
      expect(results.map((result) => result.kind)).toEqual(["update", "cacheGeneration"])
    })
  })
}
