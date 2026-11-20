---
"@xonava/core": patch
---

`V1_REQUIRED_GUARANTEES` lists `predicate.pushdownEquivalence` for `postgresql`, `mysql` and `d1`, which now prove it. The certificate emitter refuses a set without a proven record for it, and `assertCertifiedOperations` (and so production startup) refuses an operation with data access on an adapter whose verified set lacks it. Supersedes the note in `predicate-pushdown-security` that production startup with data access fails until the adapters ship proofs.
