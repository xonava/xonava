---
"@xonava/core": minor
"@xonava/adapters": minor
---

CPU-heavy jobs on worker threads (Node.js): `createWorkerThreadPool` and `threadedJob` in `@xonava/adapters/node`. The parent keeps the claim, heartbeat and fenced commit; an aborted, timed-out or lost job's thread is stopped and nothing is committed. A job handler may throw `JobCapacityError` to have its claim released without consuming an attempt.
