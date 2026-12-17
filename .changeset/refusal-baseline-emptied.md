---
"@xonava/core": patch
"@xonava/adapters": patch
"@xonava/testing": patch
---

Clearer refusal messages: the remaining 103 messages written before the what/why/`Fix:` rule now name what was refused, why, and a concrete `Fix:`, and `scripts/verification/refusalMessageBaseline.json` is empty. They cover the rule and sequence engines, temporal stores, rate-limit and resilience options, the bootstrap compiler, certified-capability checks and the invariant manifest, read models, the CLI and CRUD client, the Drizzle entity definition, D1, PostgreSQL and MySQL identifier, column-map, batch-limit and result-shape checks, delivery record backends, persisted job scope, and workflow child plans. Only the internal message text changes (and the `remedy` it now carries): error classes, codes, public messages and behaviour are unchanged. `D1BatchLimitExceededError` messages now end with a `Fix:` (stage fewer or smaller statements, or raise the configured limit). The `verify:refusals` check now also reads the call sites of a same-file helper that throws its parameter (`fail(message)`), so refusals raised through such helpers can no longer hide from it.
