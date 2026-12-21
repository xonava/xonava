---
"@xonava/core": minor
"@xonava/adapters": minor
---

Authorization and the operation pipeline do less work per request, and decide exactly as before.

- `createAbacBundleCache({ maxEntries })` (`@xonava/core/domain`) is the recommended way to implement `resolveAbacBundle`: `cache.create(input)` takes what `createAbacBundle` takes, asks the policy provider on every call and returns the same verified bundle object (same `securityDigest`) for the same policies, context, catalog, mode and time. A changed policy gives a new bundle at once; failures are never cached. The standalone guide uses it.
- A request resolves one ABAC bundle per module: the CRUD handlers share the first answer (access check, scope, write authorizer, includes), so a write no longer asks the host again inside its transaction. The response read back after a commit resolves again. A failed resolution is not remembered. Handlers also skip the repeated digest check and durable-predicate check on a bundle they already verified.
- The tiered ABAC scope is built right-nested and is linear in the number of policies instead of tiers times policies; its truth table is unchanged and a single-tier scope is byte-identical. Tier decisions group policies in one pass, and the action scope, its simplified form, the policies of an action and the ordered field-read policies are computed once per verified bundle instead of per request or per row.
- The predicate evaluator checks the depth of a frozen predicate once and looks `in` lists of strings or numbers up in a set; the plan-constrained repository is built once per entity and a plan's field sets are real sets.
- `createOperation` and `defineReadModel` validate a definition once: the frozen result is recognised, a copy or a spread is validated in full.
- `evaluateRuleSet(compiled, facts, at, { trace: "none" })` skips the per-rule trace (the default, `"full"`, is unchanged); rule windows are parsed once and a rule whose required equality cannot hold is skipped before its predicate runs.

Nothing to change when upgrading. `@xonava/core/domain` also exports `isVerifiedAbacBundle`, `isVerifiedPolicyList`, `createAbacBundleCache`, `AbacBundleCache` and `AbacBundleCacheOptions`; `@xonava/core/rules` exports `RuleEvaluationOptions`; `policiesForAction` now returns a read-only list.
