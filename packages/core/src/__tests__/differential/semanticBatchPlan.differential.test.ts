import { describe, expect, it } from "vitest"
import { forAllAsync, type Rng } from "./harness"
import { DIFFERENTIAL_FIELDS, generatePredicate, generateRecord, shrinkPredicate, shrinkRecord } from "./arbitraries"
import { generatePatch, shrinkCase, shrinkList } from "./predicateArbitraries"
import { Predicate, type PredicateNode } from "../../domain/predicate"
import { evaluatePredicate } from "../../domain/evaluatePredicate"
import { ForbiddenError } from "../../domain/errors"
import type { PersistenceProvider } from "../../persistence"
import { checkCommand, deleteCommand, insertCommand, updateCommand } from "../../persistence"
import { createAuthorizedExecutionPlan, type AuthorizedExecutionPlan } from "../../security"
import { constrainSemanticCommands, createPlanConstrainedPersistenceProvider } from "../../operation/authorizationPlanEnforcement"

/**
 * The semantic atomic batch and the standard plan-constrained repository share one enforcement implementation.
 * For the same plan, rows and write, both must refuse the same writes (ForbiddenError) and, when they accept,
 * leave exactly the same rows behind. The semantic side applies its commands the way a database applies the
 * constrained condition: a row is written only if the id matches and the final condition holds.
 */

type Row = Record<string, unknown>
const principal = { id: "user-1", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-09-10T00:00:00.000Z" } } as const
const scope = { kind: "tenant", tenantId: "tenant-1" } as const
const capabilities = { interactiveTransactions: false, atomicBatch: false, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false, maxPageSize: 100, maxBindParams: 100, maxStatementBytes: 100_000 } as const
const fieldKeys = DIFFERENTIAL_FIELDS.map((field) => field.key)
const entity = { name: "records", primaryKey: "id", fields: ["id", ...fieldKeys] }

function makePlan(mandatory: PredicateNode, writable: ReadonlySet<string>): AuthorizedExecutionPlan {
  return createAuthorizedExecutionPlan({
    identity: { actor: principal, subject: principal }, scope, action: "records.write", operationKind: "mutation",
    readableFields: new Set(fieldKeys), writableFields: writable, obligations: [], dynamicFacts: [],
    policy: { key: "policy", version: 1, digest: "a".repeat(64) }, mandatoryResourcePredicate: mandatory,
  } as never)
}

function applyPatch(row: Row, patch: Row): Row {
  const next: Row = { ...row }
  for (const [key, value] of Object.entries(patch)) if (value !== undefined) next[key] = value
  return next
}

/** A table that stands in for a SQL repository on the standard path. */
function table(initial: Row[]) {
  const rows: Row[] = initial.map((row) => ({ ...row }))
  const repository = {
    findById: async () => null,
    findMany: async () => ({ rows: [], rowCount: 0, page: 1, pageSize: 10 }),
    insert: async (data: Row) => { rows.push({ ...data }); return data },
    update: async () => { throw new Error("unused") },
    delete: async () => { throw new Error("unused") },
    updateManyWhere: async (filter: PredicateNode, data: Row): Promise<number> => {
      let count = 0
      for (let index = 0; index < rows.length; index++) if (evaluatePredicate(rows[index]!, filter)) { rows[index] = applyPatch(rows[index]!, data); count++ }
      return count
    },
    deleteWhere: async (filter: PredicateNode): Promise<{ deletedCount: number }> => {
      const before = rows.length
      for (let index = rows.length - 1; index >= 0; index--) if (evaluatePredicate(rows[index]!, filter)) rows.splice(index, 1)
      return { deletedCount: before - rows.length }
    },
  }
  return { rows, repository }
}

type Kind = "insert" | "update" | "delete" | "check"
interface Case { kind: Kind; mandatory: PredicateNode; caller: PredicateNode; patch: Row; rows: Row[]; target: number; restrictWritable: boolean }

const generateCase = (rng: Rng): Case => ({
  kind: rng.pick(["insert", "update", "delete", "check"] as const),
  mandatory: generatePredicate(rng, { portable: true, maxDepth: 3 }),
  caller: rng.bool(0.4) ? Predicate.literal(true) : generatePredicate(rng, { portable: true, maxDepth: 2 }),
  patch: generatePatch(rng, { undefinedRate: 0 }),
  rows: Array.from({ length: 5 }, (_, index) => ({ ...generateRecord(rng), id: `r${index}` })),
  target: rng.int(5),
  restrictWritable: rng.bool(0.25),
})
const describeCase = (value: Case): string => JSON.stringify(value, (_key, item: unknown) => (item instanceof Date ? `Date(${item.toISOString()})` : item), 2)
const shrink = shrinkCase<Case>({ mandatory: shrinkPredicate, caller: shrinkPredicate, patch: shrinkRecord, rows: shrinkList(shrinkRecord) })

describe("semantic atomic batch vs the standard plan-constrained path", () => {
  it("accepts and refuses the same writes and leaves the same rows", async () => {
    const stats = { accepted: 0, refused: 0, changed: 0 }
    await forAllAsync("semantic batch differential", generateCase, async (input) => {
      const patch = Object.fromEntries(Object.entries(input.patch).filter(([key]) => fieldKeys.includes(key)))
      if (Object.keys(patch).length === 0) return
      const writable = new Set(input.restrictWritable ? ["id", ...Object.keys(patch).slice(0, Math.max(0, Object.keys(patch).length - 1))] : ["id", ...fieldKeys])
      const plan = makePlan(input.mandatory, writable)
      const targetId = `r${input.target}`
      const insertValues: Row = { ...patch, id: "new" }

      // Standard path.
      const standard = table(input.rows)
      const repository = createPlanConstrainedPersistenceProvider({ dialect: "test", capabilities, repository: () => standard.repository } as unknown as PersistenceProvider, plan)
        .repository({ name: "records", fields: {} } as never) as unknown as {
          insert(data: Row): Promise<unknown>
          updateManyWhere(filter: PredicateNode, data: Row): Promise<number>
          deleteWhere(filter: PredicateNode): Promise<{ deletedCount: number }>
        }
      const idFilter = Predicate.and(Predicate.eq("id", targetId), input.caller)
      let standardRefused = false
      // A check has no standard-path verb: it must match exactly when the constrained delete would delete the row.
      let standardMatched = false
      try {
        if (input.kind === "insert") await repository.insert(insertValues)
        else if (input.kind === "update") await repository.updateManyWhere(idFilter, patch)
        else if (input.kind === "delete") await repository.deleteWhere(idFilter)
        else standardMatched = (await repository.deleteWhere(idFilter)).deletedCount > 0
      } catch (error) {
        if (!(error instanceof ForbiddenError)) throw error
        standardRefused = true
      }

      // Semantic path.
      const semantic = input.rows.map((row) => ({ ...row }))
      let semanticRefused = false
      let semanticMatched = false
      try {
        const command = input.kind === "insert" ? insertCommand({ entity, values: insertValues })
          : input.kind === "update" ? updateCommand({ entity, id: targetId, values: patch, condition: input.caller })
            : input.kind === "delete" ? deleteCommand({ entity, id: targetId, condition: input.caller })
              : checkCommand({ entity, id: targetId, condition: input.caller })
        const [constrained] = constrainSemanticCommands([command], plan)
        if (constrained!.kind === "insert") semantic.push({ ...constrained!.values })
        else if (constrained!.kind === "update" || constrained!.kind === "delete" || constrained!.kind === "check") {
          const index = semantic.findIndex((row) => row.id === constrained!.id)
          if (index >= 0 && (constrained!.condition === undefined || evaluatePredicate(semantic[index]!, constrained!.condition))) {
            if (constrained!.kind === "check") semanticMatched = true
            else if (constrained!.kind === "delete") semantic.splice(index, 1)
            else semantic[index] = applyPatch(semantic[index]!, constrained!.values)
          }
        }
      } catch (error) {
        if (!(error instanceof ForbiddenError)) throw error
        semanticRefused = true
      }

      expect(semanticRefused, `refusal parity for ${input.kind}`).toBe(standardRefused)
      if (standardRefused) { stats.refused++; return }
      stats.accepted++
      if (input.kind === "check") {
        expect(semanticMatched, "check matches what the constrained delete matches").toBe(standardMatched)
        expect(semantic).toEqual(input.rows)
        return
      }
      expect(semantic).toEqual(standard.rows)
      if (JSON.stringify(semantic) !== JSON.stringify(input.rows)) stats.changed++
    }, { runs: 1500, shrink, describe: describeCase })
    expect(stats.accepted).toBeGreaterThan(100)
    expect(stats.refused).toBeGreaterThan(20)
    expect(stats.changed).toBeGreaterThan(50)
  })

  it("agrees on the conjunction: a semantic condition is never weaker than the standard WHERE", async () => {
    await forAllAsync("semantic condition not weaker", generateCase, async (input) => {
      const patch = Object.fromEntries(Object.entries(input.patch).filter(([key]) => fieldKeys.includes(key)))
      if (input.kind === "insert" || Object.keys(patch).length === 0) return
      const plan = makePlan(input.mandatory, new Set(["id", ...fieldKeys]))
      let constrained
      try { [constrained] = constrainSemanticCommands([updateCommand({ entity, id: "r0", values: patch, condition: input.caller })], plan) } catch (error) { if (error instanceof ForbiddenError) return; throw error }
      if (constrained!.kind !== "update") throw new Error("kind changed")
      for (const row of input.rows) {
        const holds = constrained!.condition === undefined || evaluatePredicate(row, constrained!.condition)
        if (holds) {
          expect(evaluatePredicate(row, input.caller), "caller condition").toBe(true)
          expect(evaluatePredicate(row, input.mandatory), "pre-image mandatory").toBe(true)
          expect(evaluatePredicate(applyPatch(row, patch), input.mandatory), "post-image mandatory").toBe(true)
        }
      }
    }, { runs: 800, shrink, describe: describeCase })
  })
})
