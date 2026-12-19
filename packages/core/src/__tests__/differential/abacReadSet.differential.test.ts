import { describe, expect, it, vi } from "vitest"
import { forAllAsync, type Rng } from "./harness"
import { ABAC_MODULE, ABAC_PROPERTY_TIMEOUT_MS, FIELD_KEYS, POLICY_CASE_OPTIONS, generatePolicies, generateRows } from "./abacArbitraries"
import { DIFFERENTIAL_FIELDS } from "./arbitraries"
import { resolveAbacReadSet } from "../../domain/abacReadSet"
import { projectResponseRecord, resolveFieldReadOverrides } from "../../domain/fieldAccess"
import type { FieldDescriptor, FieldFormat } from "../../persistence/provider"
import type { NormalizedAbacPolicy } from "../../domain/abacTypes"

/**
 * Projection pushdown under ABAC: the response built from the narrowed read-set row is, for every requested field, the
 * response built from the full row. The oracle is the production pipeline itself (`resolveFieldReadOverrides`, then
 * `projectResponseRecord`, then the requested fields) run on both rows, over generated policies (allow and deny, conditional
 * and not, ties, allowlists, the reserved `*` key, NULL and missing values, foreign-module and non-read policies).
 */
vi.setConfig({ testTimeout: ABAC_PROPERTY_TIMEOUT_MS })

const FORMATS: ReadonlyArray<FieldFormat | undefined> = [undefined, undefined, "text", "email", "phone", "identifier", "date", "json"]

interface ReadSetCase {
  policies: NormalizedAbacPolicy[]
  rows: Array<Record<string, unknown>>
  formats: Record<string, FieldFormat | undefined>
  requested: string[]
}

function generateCase(options: Parameters<typeof generatePolicies>[1]) {
  return (rng: Rng): ReadSetCase => {
    const formats: Record<string, FieldFormat | undefined> = {}
    for (const field of FIELD_KEYS) formats[field] = rng.pick(FORMATS)
    const requested = rng.subset(FIELD_KEYS, 0.4)
    return { policies: generatePolicies(rng, { foreignRate: 0.15, ...options }), rows: generateRows(rng, 10), formats, requested: requested.length === 0 ? [rng.pick(FIELD_KEYS)] : requested }
  }
}

function entityOf(formats: Record<string, FieldFormat | undefined>): { fields: Record<string, FieldDescriptor> } {
  const fields: Record<string, FieldDescriptor> = {}
  for (const { key } of DIFFERENTIAL_FIELDS) fields[key] = { type: "string", ...(formats[key] ? { format: formats[key] } : {}) }
  return { fields }
}

/** What a database returns: every column present, a missing value is NULL. */
const durable = (row: Record<string, unknown>) => Object.fromEntries(FIELD_KEYS.map((key) => [key, Object.hasOwn(row, key) ? row[key] : null]))

function response(args: { entity: ReturnType<typeof entityOf>; policies: NormalizedAbacPolicy[]; row: Record<string, unknown>; requested: readonly string[] }): Record<string, unknown> {
  const projected = projectResponseRecord({ entity: args.entity, record: args.row, overrides: resolveFieldReadOverrides({ policies: args.policies, moduleKey: ABAC_MODULE, record: args.row }) })
  return Object.fromEntries(args.requested.filter((field) => Object.hasOwn(projected, field)).map((field) => [field, projected[field]]))
}

const SCENARIOS: Array<{ name: string; options: Parameters<typeof generatePolicies>[1] }> = [
  { name: "read maps everywhere", options: { fieldAccessRate: 0.9 } },
  { name: "conditional read maps with ties", options: { fieldAccessRate: 0.9, unconditionalRate: 0.2, min: 2, max: 7 } },
  { name: "read maps with the reserved * key (allowlists)", options: { fieldAccessRate: 1, wildcardRate: 0.5 } },
]

describe("ABAC differential: pushdown read set ⇒ the full row's response", () => {
  for (const scenario of SCENARIOS) {
    it(`narrowed row answers like the full row (${scenario.name})`, () => forAllAsync(
      `abac read set vs full row ${scenario.name}`,
      generateCase(scenario.options),
      async ({ policies, rows, formats, requested }) => {
        const entity = entityOf(formats)
        const set = resolveAbacReadSet({ policies, moduleKey: ABAC_MODULE, columns: entity.fields, requested, required: [] })
        expect(set.kind).toBe("pushdown")
        if (set.kind !== "pushdown") return
        expect(requested.every((field) => set.fields.includes(field))).toBe(true)
        for (const full of rows.map(durable)) {
          const narrow = Object.fromEntries(set.fields.map((field) => [field, full[field]]))
          expect(response({ entity, policies, row: narrow, requested })).toEqual(response({ entity, policies, row: full, requested }))
          // Byte-identical, key order included.
          expect(JSON.stringify(response({ entity, policies, row: narrow, requested }))).toBe(JSON.stringify(response({ entity, policies, row: full, requested })))
        }
      },
      { runs: 300, describe: POLICY_CASE_OPTIONS.describe },
    ))
  }

  it("the oracle can tell a read set that is one column short (a narrowed row without a condition column answers differently)", () => {
    let detected = 0
    return forAllAsync(
      "abac read set negative control",
      generateCase({ fieldAccessRate: 0.9, unconditionalRate: 0.2, min: 2, max: 7 }),
      async ({ policies, rows, formats, requested }) => {
        const entity = entityOf(formats)
        const set = resolveAbacReadSet({ policies, moduleKey: ABAC_MODULE, columns: entity.fields, requested, required: [] })
        if (set.kind !== "pushdown") return
        for (const dropped of set.fields.filter((field) => !requested.includes(field))) {
          for (const full of rows.map(durable)) {
            const short = Object.fromEntries(set.fields.filter((field) => field !== dropped).map((field) => [field, full[field]]))
            if (JSON.stringify(response({ entity, policies, row: short, requested })) !== JSON.stringify(response({ entity, policies, row: full, requested }))) detected += 1
          }
        }
      },
      { runs: 200, describe: POLICY_CASE_OPTIONS.describe },
    ).then(() => { expect(detected).toBeGreaterThan(0) })
  })
})
