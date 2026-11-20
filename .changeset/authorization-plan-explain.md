---
"@xonava/core": minor
---

New `explainAuthorizationPlan` in `@xonava/core/domain` explains a collection operation's repository plan without executing anything: the normalized predicate the repository receives (the structural predicate ANDed with the ABAC row scope), the field read plan, and a list of restrictions, each attributed to the policy that produced it. A refused plan returns `allowed: false` with the reason code enforcement throws, and no plan. The predicate and refusal come from the same functions enforcement uses. The shared predicate builder `buildCollectionAccessPredicate` is now used by both the authorized repository and the explanation. Results are deeply frozen, and an unverified or forged bundle is rejected.
