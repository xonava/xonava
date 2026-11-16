---
"@xonava/core": patch
"@xonava/testing": patch
---

Operation contracts are now specified and tested. Nested atomicity: a nested operation never opens its own transaction or commits on its own, and any nested failure aborts the whole root transaction at every depth, even when the parent catches the error (`abort-parent`; savepoints remain future opt-in work). Operation ordering: the order idempotency reservation, transaction, pre-image authorization, mutation, post-image check, audit and outbox, commit, post-commit work, idempotency finalization is now a normative numbered list in `docs/spec/operation-ordering.md`, with the durable state after each boundary. Post-commit work runs before idempotency finalization. New core and adapter tests pin the exact sequence, and new `@xonava/testing` crash suites kill a process after the reservation, the uncommitted mutation, the commit and the finalization on PostgreSQL, MySQL and D1 and assert the recovered state. No runtime behaviour changes.
