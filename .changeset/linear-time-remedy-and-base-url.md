---
"@xonava/core": patch
"@xonava/adapters": patch
---

Two string operations now run in linear time on any input: reading `error.remedy` from an error message, and removing the trailing slashes of a typed client's `baseUrl`. Both used a regular expression that could backtrack quadratically on long runs of whitespace or slashes (CodeQL `js/polynomial-redos`). A `Fix:` clause that is only whitespace no longer yields a whitespace remedy; `remedy` is absent instead.
