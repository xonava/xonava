---
"@xonava/adapters": patch
---

MySQL job retention: overlapping `prune` calls no longer fail with an InnoDB deadlock from the orphan execution-history sweep or the job-progress `prune`. Both are single idempotent DELETE statements and are now repeated on a deadlock, up to five times, like the job batch delete already was.
