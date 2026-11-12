import { describe, expect, it, vi } from "vitest"
import { forAllAsync } from "./harness"
import { ABAC_ACTIONS, ABAC_PROPERTY_TIMEOUT_MS, POLICY_CASE_OPTIONS, bindPolicies, generatePolicies, generateRows } from "./abacArbitraries"
import { generateWriteCases, referenceRecordDecision, referenceWriteDecision, writeOutcome, type WriteCase } from "./abacOracle"
import { evaluateAbacActionForCollection, evaluateAbacRecordAction } from "../../domain/abacDecision"
import { explainAbacDecision, type AbacDecisionExplanation } from "../../domain/abacExplain"
import { resolveFieldReadOverrides } from "../../domain/fieldAccess"
import type { NormalizedAbacPolicy } from "../../domain/abacTypes"

/**
 * explainAbacDecision must never disagree with enforcement: for every generated bundle, record, collection and write,
 * its verdict, deciding tier, scope, field plan and refused fields equal what the enforcing functions produce, and its
 * per-policy outcomes are consistent with the tier that decided.
 */

vi.setConfig({ testTimeout: ABAC_PROPERTY_TIMEOUT_MS })

interface ExplainCase {
  policies: NormalizedAbacPolicy[]
  rows: Array<Record<string, unknown>>
  writes: WriteCase[]
}

const SCENARIOS = [
  { name: "mixed bundles", options: {} },
  { name: "conditional-only bundles with heavy ties", options: { unconditionalRate: 0, min: 2, max: 7 } },
  { name: "deny-heavy bundles", options: { unconditionalRate: 0.6, min: 2, max: 6 } },
] as const

/** Outcomes must follow the deciding tier: above it nothing matched, below it nothing was consulted. */
function assertTierConsistency(decision: AbacDecisionExplanation, context: string): void {
  for (const policy of decision.policies) {
    if (decision.priority === undefined) {
      expect(policy.outcome, `no tier decided: ${context}`).toBe("not-matched")
    } else if (policy.priority > decision.priority) {
      expect(policy.outcome, `above the deciding tier: ${context}`).toBe("not-matched")
    } else if (policy.priority < decision.priority) {
      expect(policy.outcome, `below the deciding tier: ${context}`).toBe("shadowed")
    }
    if (policy.deciding) {
      expect(policy.priority, `deciding policy tier: ${context}`).toBe(decision.priority)
      expect(["matched", "unknown"], `deciding policy outcome: ${context}`).toContain(policy.outcome)
    }
  }
  if (decision.allowed) expect(decision.policies.some(policy => policy.deciding && policy.effect === "allow" && policy.outcome === "matched"), context).toBe(true)
}

describe("ABAC differential: explanations agree with enforcement", () => {
  for (const scenario of SCENARIOS) {
    it(`explains record, collection and write decisions exactly (${scenario.name})`, async () => {
      await forAllAsync<ExplainCase>(`abac explain ${scenario.name}`, rng => {
        const rows = generateRows(rng, 8)
        return { policies: generatePolicies(rng, scenario.options), rows, writes: generateWriteCases(rng, rows) }
      }, async ({ policies, rows, writes }) => {
        const bundle = await bindPolicies(policies)
        for (const action of ABAC_ACTIONS) {
          const collection = evaluateAbacActionForCollection({ bundle, action })
          const explainedCollection = explainAbacDecision({ bundle, action })
          expect(explainedCollection.allowed, `collection ${action}`).toBe(collection.allowed)
          expect(explainedCollection.scope, `collection scope ${action}`).toEqual(collection.scope)
          expect(explainedCollection.decisions[0]!.reasonCode).toBe(collection.reasonCode)

          for (const row of rows) {
            const context = `${action} on ${JSON.stringify(row)}`
            const decision = evaluateAbacRecordAction({ bundle, action, record: row })
            const explained = explainAbacDecision({ bundle, action, record: row, write: false })
            expect(explained.allowed, `record verdict: ${context}`).toBe(decision.allowed)
            expect(explained.decisions[0]!.allowed, `record decision: ${context}`).toBe(decision.allowed)
            expect(explained.decisions[0]!.priority, `record tier: ${context}`).toBe(referenceRecordDecision(bundle, action, row).priority)
            expect(explained.decisions[0]!.reasonCode, `record reason: ${context}`).toBe(decision.reasonCode)
            assertTierConsistency(explained.decisions[0]!, context)
            if (action === "read") expect(explained.fieldRead, `field plan: ${context}`).toEqual(resolveFieldReadOverrides({ policies: bundle.policies, moduleKey: bundle.moduleKey, record: row }))
          }
        }

        for (const write of writes) {
          const context = JSON.stringify(write)
          const outcome = writeOutcome(bundle, write)
          const explained = explainAbacDecision({
            bundle,
            action: write.action,
            record: write.record,
            ...(write.existing !== undefined ? { existing: write.existing } : {}),
            ...(write.changedFields !== undefined ? { changedFields: write.changedFields } : {}),
          })
          expect(explained.allowed, `write verdict: ${context}`).toBe(outcome === "ok")
          if (outcome !== "ok" && !outcome.startsWith("INVALID:")) expect(outcome.startsWith(explained.refusal!), `write refusal: ${context}`).toBe(true)
          const images = write.existing !== undefined ? [write.existing, write.record] : [write.record]
          expect(explained.decisions.map(decision => decision.subject)).toEqual(write.existing !== undefined ? ["pre-image", "post-image"] : ["record"])
          images.forEach((image, index) => {
            const reference = referenceWriteDecision(bundle, write.action, image)
            expect(explained.decisions[index]!.allowed, `image ${index}: ${context}`).toBe(reference.allowed)
            expect(explained.decisions[index]!.priority, `image ${index} tier: ${context}`).toBe(reference.priority)
            assertTierConsistency(explained.decisions[index]!, context)
          })
          if (outcome.startsWith("ABAC_FIELD_WRITE_DENIED:")) {
            expect([...explained.refusedFields!].sort().join(","), `refused fields: ${context}`).toBe(outcome.slice("ABAC_FIELD_WRITE_DENIED:".length))
          }
          if (outcome === "ok" || write.action === "delete") expect(explained.refusedFields, `no refused fields: ${context}`).toEqual([])
        }
      }, { runs: 150, ...POLICY_CASE_OPTIONS })
    })
  }
})
