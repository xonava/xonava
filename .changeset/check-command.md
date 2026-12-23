---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Semantic atomic batches have a `check` command (`checkCommand`): it asserts that a row exists and meets a version or condition, writes nothing, and fails the whole batch with `ConflictError` otherwise. A custom semantic batch provider must handle the new kind, and the contract suite now tests it.
