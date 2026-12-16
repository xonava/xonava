# Error reference

Canonical machine identities are normatively enumerated in [`../spec/errors.md`](../spec/errors.md), covering authentication/authorization, validation/business-rule, conflict/OCC/stale claim, not-found, rate-limit, missing capability, configuration, persistence/dependency, required audit/outbox context, and operation/effect lifecycle failures.

Every error exposes safe classification through the public domain surface. Internal details/causes are not automatically safe. Core errors contain no HTTP status; exhaustive mappings in `@xonava/adapters/http` are transport policy. `FrameworkCoreErrorCode` realizes the normative catalog and ER1 tests prevent coverage drift.

## Refusal messages

Errors a developer or operator fixes by changing code or configuration name what was refused, why, and the change that fixes it, in the form `<what was refused and why>. Fix: <the change>.` The change is also exposed as `FrameworkCoreError.remedy`. The convention, the errors it covers and the check that enforces it (`npm run verify:refusals`) are described in [Understand errors](../guides/understanding-errors.md). `remedy`, like `message`, is not a public response field.
