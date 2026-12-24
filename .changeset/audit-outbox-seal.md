---
"@xonava/core": minor
"@xonava/adapters": minor
---

Sealed outbox rows, opt-in: the audit keyring seals outbox rows at write, `deliverOutboxMessage({ seals })` verifies before publishing and dead-letters a wrong or missing seal, activation adopts existing rows, and governance erasure re-seals what it empties. Needs migration `0023` (PostgreSQL), `0025` (MySQL) or `0024` (D1).
