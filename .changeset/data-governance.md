---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Data governance (`@xonava/core/governance`): a `governance` declaration on `defineEntity`, legal holds (managed as pipeline operations with atomic audit) checked by every delete
statement, business retention, subject export and erasure as resumable requests, per-subject data keys, and HTTP handlers (`createGovernanceHandlers`) with route contracts.
**Upgrading:** apply the data governance migration (PostgreSQL `0021`, MySQL `0023`, D1 `0022`) before deploying: every
framework delete and prune reads the holds table and fails without it. On MySQL a delete refused by a foreign key is now a
`BusinessRuleError` (as on PostgreSQL and D1) instead of a `PersistenceError`. `createGovernanceRouteContracts` also types `createOperationClient`.
