---
"@xonava/core": minor
"@xonava/adapters": minor
---

`InboxPort.replay()` accepts only a core-issued grant. The deprecated `authorized: true` boolean is removed and is never honoured, so a replay without a grant is refused. To migrate, issue a grant with `issueReplayGrant(plan, key)` from `@xonava/core/events` (where `plan` is a mutation `AuthorizedExecutionPlan`) and pass it as `grant`. Each grant authorizes one replay; issue a new one to replay again.
