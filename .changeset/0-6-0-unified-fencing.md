---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

One fencing token type and one check for jobs, workflows, schedules, inbox and outbox deliveries, leases and job progress.

- `FencingToken` (`@xonava/core/domain`): `{ resource, owner, token }`, created only by the store that grants a claim and passed back unchanged. `resource` is built by `fencingResource(kind, ...parts)` (`job:<id>`, `workflow:<id>`, `schedule:<id>`, `inbox:...`, `outbox:...`, `lease:...`); a store refuses a fence whose resource is not the one addressed, so a token never fences another resource or another component kind. New helpers: `createFencingToken`, `isFencingToken`, `fencingTokensEqual` (exact, constant-shape, no prefix matching), `fenceCovers`, `fencingResourceKind`, `FENCING_KINDS`, `FENCED_OUT`.
- One refusal everywhere: `FencedOutError` (a `StaleClaimError`, code `STALE_CLAIM`) for methods that throw; `{ applied: false, reason: "fenced-out" }` for job results; `false` for boolean methods. `WorkflowLeaseLostError` now extends `FencedOutError`.
- Port changes (breaking for custom store implementers):
  - `JobStore`: `RenewLeaseArgs`, `StartJobArgs`, `CompleteJobArgs`, `RetryJobArgs`, `ReleaseJobArgs`, `FailJobArgs` take `fence` instead of `workerId` + `claimToken`; `StoredJob.fence` carries the claim (`claimToken` and `leaseOwner` stay as data). `JobStartResult.reason` and `JobTransitionResult.reason` use `"fenced-out"` instead of `"LEASE_LOST"`. `JobProgressFence` is `{ jobId, attempt, fence }`.
  - `ScheduleStore`: `AdvanceScheduleArgs`, `ReleaseScheduleArgs`, `RenewScheduleLeaseArgs` take `fence`; `FencedScheduleClaim.fence` replaces `claimToken`.
  - `WorkflowStore`: `WorkflowFence` is `{ instanceId, revision, fence }`; `WorkflowClaim` is `{ instance, fence }`.
  - `InboxPort` / `OutboxStore`: `renew`, `acknowledge`, `scheduleRetry`, `deadLetter`, `markPublished`, `recordFailure` take `fence` in place of the token (same positions, so the `io` slots are unchanged); the pure transitions take `fence` too (`inboxClaimFence` / `outboxClaimFence` derive it from a claimed record). The stored record is unchanged.
  - `LeasePort`: `renew(resource, fence, durationMs)`, `release(resource, fence)`, `assertCurrent(resource, fence)`; `FencedLease` carries `fence` instead of `claimToken` (`fencingToken`, the monotonic counter, stays). `LEASE_IO` slots are now `renew: 3, release: 2, assertCurrent: 2`.
- No database change: `fence.owner` and `fence.token` map onto the existing owner and claim-token columns and are compared in the same SQL `WHERE` (or the same row-locked / compare-and-set transition) as before. No migration.
- `@xonava/testing`: `runFencingContractTests` with `jobFencingSubject`, `workflowFencingSubject`, `scheduleFencingSubject`, `inboxFencingSubject`, `outboxFencingSubject` and `leaseFencingSubject`, run against in-memory models and the PostgreSQL, MySQL and D1 stores.

Migration for custom store implementers:

- Return the `FencingToken` from your claim method (`StoredJob.fence`, `FencedScheduleClaim.fence`, `WorkflowClaim.fence`, `FencedLease.fence`) built with `createFencingToken(fencingResource(kind, id), owner, token)`; pass `fence.owner` / `fence.token` to the columns you used for the worker and claim token.
- Check `fenceCovers(fence, kind, ...parts)` (or compare `fence.resource`) before touching the row and refuse a foreign fence as a stale one; compare the token with `fencingTokensEqual` when you compare in code.
- Return `reason: "fenced-out"` where you returned `"LEASE_LOST"`; throw `FencedOutError` where you threw `StaleClaimError` for a stale claim.
- Delivery and lease stores that persisted the claim keep doing so; derive the fence from the persisted claim.
- Callers: replace `{ workerId, claimToken }` with `fence: job.fence` (and `claim.fence`, `lease.fence`); a `FencedLease` is no longer passed to the lease port, pass `lease.resource` and `lease.fence`.
- `IdempotencyPort` and `IdempotencyFinalizationPort` are unchanged.
