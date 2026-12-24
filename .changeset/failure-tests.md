---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Fixes found by breaking every outside call of the main flows (reads, writes, jobs, schedules, workflows, deliveries, approvals, bulk import), one at a time:

- Applying an approval through `createApprovalHandlers` on a store with interactive transactions (PostgreSQL, MySQL) wrote the caller's idempotency receipt before the change. The first call answered 409, and a retry with the same key answered as if the change had been applied, although it had not. The receipt now commits with the change.
- `auditGuarantee: "durable"` failed every write with a shipped outbox sink, because the audit record it queued held a `Date`. The payload is now JSON (`occurredAt` is an ISO string).
- A custom operation that owes no cache invalidation answered 500 to every retry after its first response was lost, when no cache adapter was configured. The retry now gets the committed result.
- A read audit that could not be written failed a detail read. It is best effort, as it already was for a list; the loss is reported as the telemetry event `audit.read.failure`.
- The audit sanitizer replaced the digits of some UUIDs with `[phone redacted]`, so the record no longer named its resource. A value that is exactly a UUID is kept.
- Best-effort work that never answers no longer holds finished work back: a best-effort audit write, giving back an idempotency reservation, the count of jobs or workflows without authority, and the store of a rate limit declared `fail-open` are waited for at most five seconds (`BEST_EFFORT_WAIT_MS`, `waitForBestEffort` in `@xonava/core/resilience`).
