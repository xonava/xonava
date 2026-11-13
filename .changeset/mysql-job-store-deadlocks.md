---
"@xonava/adapters": patch
---

MySQL job store: `release`, `renewLease`, `cancel` and the job transitions now repeat their write when InnoDB picks it as a deadlock victim (up to five retries), and `claimDue` retries lock conflicts five times instead of three. A deadlocked transition or cancel used to be reported as `HISTORY_FAILED`; it is now re-run. Every retried write is guarded by the claim token or the row's state.
