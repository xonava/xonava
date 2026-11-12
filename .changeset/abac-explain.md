---
"@xonava/core": patch
"@xonava/testing": patch
---

New `explainAbacDecision` in `@xonava/core/domain` explains an ABAC decision without enforcing it: the relevant policies with how each matched (`matched`, `unknown`, `not-matched`, `shadowed`), the deciding tier, and the collection scope, field read plan or refused write fields. Its verdict and refusal reason always equal what enforcement decides for the same input; a differential suite checks this over generated bundles. `formatAbacExplanation` renders it as text. New `expectAbacDecision` in `@xonava/testing/abac` asserts a decision in a policy test with any test runner and reports a mismatch with the full explanation.
