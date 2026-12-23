---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Audit records can carry a bounded human reason (`audit.resolveReason`, `audit.reasonRequired`), covered by the audit chain and erasable
like the actor. Apply migration 0017 (PostgreSQL), 0019 (MySQL) or 0018 (D1). Records without a reason seal as before.
