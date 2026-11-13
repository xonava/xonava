# Testing profile

- Unit tests prove a local algorithm or state machine.
- Integration tests prove behavior against a real runtime/provider.
- Contract tests prove a reusable contract boundary.
- Conformance tests compare providers against the same semantics.
- Race tests exercise concurrent decisions.
- Crash/replay tests prove durable outcomes across termination/restart.
- Certification binds evidence and source to a named guarantee set.
- Architecture tests prove dependency direction, exports, cycles, ownership, and tree shaking.

Use the `@xonava/testing` workspace and provider-specific commands documented in [how releases are checked](../guides/release-checks.md). A skipped mandatory provider suite is not certification.

## Explaining and testing ABAC policies

`explainAbacDecision` in `@xonava/core/domain` explains a decision without enforcing it. Pass a verified bundle, an action and, optionally, a record:

- **No record:** the collection decision for the action and the row filter a read applies (`scope`).
- **A record and `read`:** the record decision and the field read plan (`fieldRead`).
- **A record and any other action:** the write check that `assertWrite` runs. Pass `existing` for an update to explain the pre-image and the post-image. `refusedFields` lists the changed fields the field-write tier refuses. `write: false` explains a non-read action as a plain record decision.

Each decision lists the relevant policies, highest priority first. Each policy's `outcome` is `matched`, `unknown` (a NULL attribute), `not-matched` or `shadowed` (a higher tier decided first). For a collection it is `unconditional`, `conditional` or `never`. `deciding` marks the policies that decided. `allowed` and `refusal` are what enforcement decides for the same input; a differential suite checks this over generated bundles. `formatAbacExplanation` renders an explanation as text.

An explanation contains policy identifiers and conditions. Log it or use it in tests; never return it to the caller being authorized.

`expectAbacDecision` in `@xonava/testing/abac` asserts a decision in a policy test with any test runner. It throws an error that names what differed and includes the formatted explanation:

```ts
import { expectAbacDecision } from "@xonava/testing/abac"

expectAbacDecision(
  { bundle, action: "update", existing: storedRow, record: patchedRow, changedFields: ["status"] },
  { allowed: false, refusal: "ABAC_FIELD_WRITE_DENIED", refusedFields: ["status"] },
)
```
