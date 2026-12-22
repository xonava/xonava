/**
 * The framework's decisions without HTTP or a database: record decisions, field visibility and the row recheck of a small
 * bundle and of one with a few hundred policies, and a rule set of a few thousand rules. Public entry points only, so the
 * same operations run against an older release (`--root`).
 */
const POLICIES = 300
const RULES = 5000
const ROWS = 50
/** Enough bundles that ten rounds never use one twice. */
const FRESH = 20_000

const conditions = { version: 2, systemScope: { logic: "AND", conditions: [] }, userFilters: { logic: "AND", conditions: [] } }

export async function createDecisionOperations(load) {
  const domain = await load("@xonava/core/domain")
  const { compileRuleSet, evaluateRuleSet } = await load("@xonava/core/rules")
  const { Predicate: P } = domain
  const policy = (policyId, when, { effect = "allow", priority = 10, read } = {}) => ({
    source: { policyId, scopeType: "tenant_default" }, moduleKey: "bench", effect, priority,
    payload: { actions: ["read"], capabilities: [], conditions, ...(read ? { fieldAccess: { read } } : {}) }, compiledConditions: when,
  })
  const bundle = (policies) => domain.bindAbacSecurityDigest({ mode: "tenant", moduleKey: "bench", context: {}, defaultEffect: "deny", fieldCatalog: {}, policies })
  const rows = Array.from({ length: ROWS }, (_, i) => ({ id: `r${i}`, tenantId: "t1", region: `region-${i % 40}`, status: i % 7 === 0 ? "closed" : "open", amount: i * 10, secret: "s" }))
  const smallPolicies = () => [
    policy("open", P.and(P.eq("status", "open"), P.lt("amount", 400))),
    policy("closed", P.eq("status", "closed"), { effect: "deny", priority: 20 }),
    policy("mask", P.gte("amount", 100), { read: { id: "allow", amount: "allow", secret: "mask" } }),
  ]
  const small = await bundle(smallPolicies())
  // A few hundred policies that each name their region, as a per-unit grant does.
  const keyed = await bundle(Array.from({ length: POLICIES }, (_, i) => policy(`region-${i}`, P.and(P.eq("region", `region-${i}`), P.lt("amount", 1000 + i)), { priority: 10 + (i % 3), read: { id: "allow", region: "allow", amount: "allow" } })))
  // The same number of policies with nothing to index: every one has to be evaluated.
  const unkeyed = await bundle(Array.from({ length: POLICIES }, (_, i) => policy(`floor-${i}`, P.and(P.gte("amount", i), P.neq("status", "closed")))))
  const decide = (of) => () => { let allowed = 0; for (const record of rows) if (domain.evaluateAbacRecordAction({ bundle: of, action: "read", record }).allowed) allowed++; return allowed }
  const project = (of) => () => { let count = 0; for (const record of rows) count += Object.keys(domain.resolveFieldReadOverrides({ policies: of.policies, moduleKey: "bench", record })).length; return count }
  const recheck = (of) => {
    // Twice, as a second request on a cached bundle asks: that is when its scope becomes eligible for compiling.
    domain.evaluateAbacActionForCollection({ bundle: of, action: "read" })
    const required = P.and(P.eq("tenantId", "t1"), domain.evaluateAbacActionForCollection({ bundle: of, action: "read" }).scope)
    return () => { let count = 0; for (const record of rows) if (domain.evaluatePredicate(record, required)) count++; return count }
  }
  const ruleSet = compileRuleSet({
    key: "bench", version: 1, conflictResolution: { kind: "all-matches" },
    rules: Array.from({ length: RULES }, (_, i) => ({ key: `rule-${i}`, version: 1, priority: i % 10, when: P.and(P.eq("region", `region-${i % 500}`), P.gt("amount", i % 100)), actions: [{ type: "note", id: i }] })),
  })
  const at = new Date("2026-06-01T00:00:00.000Z")
  const rules = (trace) => () => evaluateRuleSet(ruleSet, { region: "region-7", amount: 50 }, at, { trace }).matches.length
  // Bundles used for one row each, as an application without a bundle cache builds them; consumed, never reused.
  const fresh = []
  for (let i = 0; i < FRESH; i++) fresh.push(await bundle(smallPolicies()))
  let next = 0
  return {
    "3 policies, record decision, 50 rows": { call: decide(small), count: 2000 },
    "3 policies, field visibility, 50 rows": { call: project(small), count: 2000 },
    "3 policies, row recheck, 50 rows": { call: recheck(small), count: 2000 },
    "3 policies, one row of a new bundle": { call: () => domain.evaluateAbacRecordAction({ bundle: fresh[next++ % fresh.length], action: "read", record: rows[1] }), count: FRESH / 10, cold: true },
    "300 keyed policies, record decision, 50 rows": { call: decide(keyed), count: 200 },
    "300 keyed policies, field visibility, 50 rows": { call: project(keyed), count: 200 },
    "300 keyed policies, row recheck, 50 rows": { call: recheck(keyed), count: 200 },
    "300 unkeyed policies, record decision, 50 rows": { call: decide(unkeyed), count: 100 },
    "300 unkeyed policies, row recheck, 50 rows": { call: recheck(unkeyed), count: 100 },
    "5000 rules, no trace": { call: rules("none"), count: 100 },
    "5000 rules, full trace": { call: rules("full"), count: 30 },
  }
}
