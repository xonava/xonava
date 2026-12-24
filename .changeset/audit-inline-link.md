---
"@xonava/core": minor
"@xonava/adapters": minor
---

Audit coverage, opt-in: `audit.link: "transaction"` links a sealed audit record into its chain in the same transaction or atomic batch as the write (PostgreSQL and MySQL with the new `auditChainHeads` table, D1 as a conditional batch). Needs migration `0023` (PostgreSQL), `0025` (MySQL) or `0024` (D1).
