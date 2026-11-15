---
"@xonava/core": patch
---

Core audit fixes, batch 2:

- ABAC: on create, a policy condition that is UNKNOWN because a present field is null stays UNKNOWN (and fails closed) even when another referenced field is omitted. Only UNKNOWN caused solely by omitted fields is discarded.
- Cache: `delete` and `set` now fence an in-flight tagged `getOrSet` for the same key, so its stale result is neither written nor joined.
- Cache: a valid tag set too large for a readable generation key is cached under a SHA-256 generation key instead of never being cached (or throwing in correctness-critical mode).
