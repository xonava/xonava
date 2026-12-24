---
"@xonava/core": patch
---

Permission checks on rows are faster again for policies with many alternatives: the depth check of skipped branches no longer allocates, and an `or` no longer looks up a compiled scope for each branch. Wide `or` predicates had become about a third slower in 0.9.
