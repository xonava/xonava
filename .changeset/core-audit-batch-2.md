---
"@xonava/core": patch
---

Core audit fixes, batch 2:

- ABAC: on create, a policy condition that is UNKNOWN because a present field is null stays UNKNOWN (and fails closed) even when another referenced field is omitted. Only UNKNOWN caused solely by omitted fields is discarded.
- Cache: `delete` and `set` now fence an in-flight tagged `getOrSet` for the same key, so its stale result is neither written nor joined.
- Cache: a valid tag set too large for a readable generation key is cached under a SHA-256 generation key instead of never being cached (or throwing in correctness-critical mode).
- Cache: `delete` and `set` now reach tagged entries that are already stored. Each tagged entry is stored under a random per-key nonce kept in the backend; `delete` and `set` retire the nonce, which makes the key's tagged entries unreadable on every instance sharing the backend. Tagged storage keys change from `__generation__:"<generation>":<key>` to `__generation__:"<nonce>|<generation>":<key>`, so existing tagged entries are not read after upgrade (they expire by TTL). A tagged `getOrSet` makes one extra backend read, and `delete`/`set` one extra backend delete.
