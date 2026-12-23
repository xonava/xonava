---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Approvals (maker-checker). An operation that declares `approval` runs only by applying a proposal others approved, in the
same transaction or atomic batch as its write (`@xonava/core/approval`); `defineEntity({ approval: "required" })` refuses
other writes. HTTP handlers, OpenAPI contracts, stores and a shared contract are included. Apply migration 0018
(PostgreSQL), 0020 (MySQL) or 0019 (D1). Opt-in.
