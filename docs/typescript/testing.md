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

### Explaining the repository plan

`explainAuthorizationPlan` in `@xonava/core/domain` explains the repository plan of a collection operation without executing anything. Pass a verified bundle, the collection action and, optionally, the framework's structural (tenant) predicate:

```ts
const plan = explainAuthorizationPlan({ bundle, action: "read", structuralScope: Predicate.eq("tenantId", tenantId) })
```

- **`allowed: false`:** the plan is refused, with `refusal` set to the reason code `assertCollectionAction` throws. No predicate or field plan is returned.
- **`predicate`:** the normalized predicate the repository receives: the structural predicate ANDed with the ABAC row scope. Caller filters are not included, because they are not authorization.
- **`allowedFields`:** `static` holds the field read plan that projection applies to every row. `row-dependent` lists the field read policies with row conditions instead, because no single plan describes such a collection.
- **`restrictions`:** each conjunct of the plan and the policies that produced it. `scope-grant` and `scope-deny` name the policy whose removal changes the row scope; a policy shadowed by a higher tier, or one that duplicates another, is not listed. `field` names the omitted or masked field (`*` is the default for every field an allowlist does not name) and the policies at the deciding priority. `structural-scope` and `default-deny` name no policy.

`predicate` and `refusal` come from the functions enforcement uses. Results are deeply frozen. An explanation contains policy identifiers and conditions, so use it for operators and tests, never for the caller being authorized.

## Holding an OpenAPI document to the handlers

`assertOpenApiMatchesHandlers` in `@xonava/testing/openapi` checks a document from `generateOpenApiDocument` against the behaviour of the real CRUD handlers. Give it the same compiled resources, the document, a `fetch` function that reaches your application (the handlers behind their HTTP router, on the persistence adapter you want evidence for), headers that your session resolution accepts and, for each module, a valid create body and update body:

```ts
import { assertOpenApiMatchesHandlers } from "@xonava/testing/openapi"

const report = await assertOpenApiMatchesHandlers({ resources }, document, {
  fetch: (request) => router(request),
  authenticatedHeaders: { cookie: "sid=test-session" },
  fixtures: { "shop.orders": { create: { name: "first" }, update: { name: "renamed" } } },
})
```

It creates, reads, updates and deletes through the documented routes and checks every response against the document: its status, its body against the documented schema, its content type and required headers. It also checks that every route the compiled bindings serve is documented and that nothing else is, that omitting a required header or query parameter gives the documented error, that an optional one can be omitted, and that a route refuses a caller without a session. A difference throws `OpenApiMismatchError`, which lists every problem. Routes declared with `defineRouteContract` are held to their contracts through `operations`, one fixture per operation id (a valid request, made fresh for each probe, and requests that provoke each declared error); see [declare route contracts](../guides/declare-route-contracts.md). The report names the responses observed and the documented statuses no scenario provoked (the 5xx statuses and, unless your fixture provokes them, 403 and 429).
