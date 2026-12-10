---
"@xonava/core": patch
"@xonava/adapters": patch
"@xonava/testing": patch
---

Retry-safe and commit-only operation effects. `retrySafeEffect` and `commitOnlyEffect` issue core-registered descriptors (a literal, spread copy, JSON round trip or cast is refused with `UntypedEffectError`); `operation.addEffect` runs a retry-safe effect once per transaction attempt and defers a commit-only effect to commit, discarding it when its attempt is rolled back or retried, so it runs exactly once. A commit-only effect that cannot be deferred is refused with `EffectNotDeferrableError`. Opt in with `createOperationContext({ strictEffectTyping: true })` to refuse the untyped `addBestEffortEffect`; untyped effects keep their behaviour in 0.6.x and the flag defaults to on in 0.7.0.
