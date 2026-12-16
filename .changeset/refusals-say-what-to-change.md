---
"@xonava/core": patch
"@xonava/adapters": patch
"@xonava/testing": patch
---

Refusals say what to change. Developer-facing refusals (configuration, entity and operation definitions, strict mutation authority, effects, read consistency, savepoints, durable codecs, workflows, the CLI and the typed client) now name what was refused, why, and end in `Fix: <the change>`. The change is exposed as `FrameworkCoreError.remedy`. Error classes, codes, categories and `instanceof` are unchanged, and the safe message and public code of every error are unchanged. Messages no longer interpolate tenant identifiers or supplied row values. A new `verify:refusals` check, part of `npm run verify`, fails when a refusal lacks the clause, and a shrink-only baseline lists the messages written before the rule. Code that matched the exact text of a refusal message must match the new text or, better, the error class and code.
