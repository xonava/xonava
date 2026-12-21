---
"@xonava/core": minor
"@xonava/adapters": minor
---

Fewer round trips on hot paths, with the same results, errors and rollback.

- Cursor pages on PostgreSQL and D1 compare `(a, b, id) > (?, ?, ?)` when every sort column shares a direction and no NULL placement is set, so the composite index serves the page (MySQL keeps the OR form, which it plans as a range scan).
- Create and update build their response from the row the write returned when the structural and read scopes provably admit it; update reads its row before the write only for the ABAC before-image or the version check; a single-row update that pins the primary key skips the candidate lookup (PostgreSQL, D1).
- A plain workflow commit is one statement on PostgreSQL and MySQL; signal delivery drops its duplicate lookup for a live instance and PostgreSQL consumes the receipt and wakes the instance in one statement; the PostgreSQL schedule claim takes its winners from the claim UPDATE.
- `includeLimits.keysPerQuery` and `includeLimits.pageSize` (default and ceiling 100) set the include chunk and page sizes.
