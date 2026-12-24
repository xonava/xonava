---
"@xonava/adapters": patch
---

Fix (MySQL): many relays or workers that delivered new messages, or took a new lease, at the same time could deadlock until the
retries ran out and the call failed. New rows are now inserted without a gap lock, and a retry waits a short random time.
