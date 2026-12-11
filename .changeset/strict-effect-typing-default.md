---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Breaking: `strictEffectTyping` now defaults to on, mirroring the `requireMutationPlan` flip in 0.5.0. Unless the environment sets `strictEffectTyping: false`, the untyped `addBestEffortEffect(name, fn)` is refused with `UntypedEffectError` and the effect never registers; only effects issued by `retrySafeEffect` and `commitOnlyEffect` are accepted. Only an explicit `false` opts out, the flag resolves to a concrete boolean on every run context, and nested operations inherit it. To migrate, replace `addBestEffortEffect(name, fn)` with `await addEffect(commitOnlyEffect({ name, run: fn }))`, or set `strictEffectTyping: false`. Core's own effects (audit, nested hand-off) are already typed, so no framework path needs the opt-out. See "Upgrading to 0.7.0" in docs/KNOWN-LIMITATIONS.md.
