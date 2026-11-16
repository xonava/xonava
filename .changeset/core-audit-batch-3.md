---
"@xonava/core": patch
---

Core audit fixes, batch 3 (durable execution authority and replay):

- A derived authority (`deriveDurableExecutionAuthority`) inherits its parent's grant without re-checking expiry, so a schedule keeps materializing occurrences after the grant that created it expires. Creating new authority from an expired grant is still refused.
- A derived authority can no longer drop or change its parent's `revalidate-on-run` policy or relax an `exact` definition version rule.
- New authority error code `AUTHORITY_REVALIDATION_UNAVAILABLE`: a revalidator that throws a retryable framework error, or does not answer in time, no longer dead-letters the job or fails the workflow. The handler still does not run and the work is retried within its retry policy. `DurableExecutionAuthorityError.kind` is now `"permanent" | "retryable"` (it was always `"permanent"`); `AUTHORITY_REVALIDATION_UNAVAILABLE` is `"retryable"`, and an exhaustive `switch` over `kind` must handle the new `"retryable"` value.
- The job dispatcher bounds authority revalidation by half the lease and passes it an abort signal.
- `createFactBackedAuthorityRevalidator` answers false when no recorded fact could be rechecked, and capturing `authorization-facts` revalidation from a plan with no recheckable fact is a `ConfigurationError`.
- A replay grant is single-use and bound to its requester: `assertReplayAuthorization` requires the request's `requestedBy` actor and subject to be the plan's identity and consumes the grant when it is presented, even if the replay then fails eligibility; a new grant is needed to try again.
- Inbox history entries of a replayed generation carry the replay's requester, reason and request time (`InboxHistoryEntry.replay`), so a second replay does not erase the first operator's attribution.
