# Approvals (maker-checker)

Normative. An approval holds an ordinary operation and its validated input, not a diff, and applying it runs that operation
through the operation pipeline. There is no second write path. Guide: [approvals](../guides/approvals.md).

## Declaration

An operation MAY declare `approval: { requiredApprovals, expiresInMs, definitionVersion, input, capture,
separationOfDuties?, batchGuard?, writes? }`. It MUST be a mutation. `requiredApprovals` is an integer from 1 to 10, or a
function of the input and request, evaluated and stored when proposing. A declaration that runs as an atomic batch MUST use
semantic commands and declare `batchGuard`. A contradiction is refused when the operation is defined.

## States

`pending → approved → applied`; `pending | approved → rejected | withdrawn`; `pending | approved` past `expiresAtMs` read as
`expired` (computed, never stored). `rejected`, `withdrawn`, `applied` and `expired` are final. Every transition is a
conditional update on the row's revision, status and tenant, and, where it needs a live proposal, its expiry. A decision
that loses that race MUST be read and decided again, so none is lost.

## Methods

Each runs as an operation: authorization, audit, idempotency, deadlines and tenant scope apply. The authorizer is asked once
per action (`propose`, `approve`, `reject`, `withdraw`, `apply`, `read`).

- **propose** parses the input with `approval.input` (parsing the result again MUST give the same canonical JSON), requires
  that the proposer may run the operation now, captures the target, and stores the canonical JSON (at most
  `maxPayloadBytes`, default 65536), its SHA-256, the operation key, definition version, tenant, proposer and their execution
  authority, target, required count and expiry. The business write does not run.
- **approve, reject** require the digest of the reviewed input. The proposer (actor or subject) MUST NOT decide. One identity
  decides once (also a unique key in the database). One rejection closes the proposal. `separationOfDuties` MAY only refuse
  more.
- **withdraw** is for the proposer.
- **apply** requires state `approved`, not expired, a matching digest, a registered operation with the same definition
  version, an input that still parses to the same JSON, the required number of decisions on that digest, the proposer and
  every counted approver still allowed (through `resolveIdentity`, the authorizer and `separationOfDuties`), and the captured
  target unchanged. The operation runs as the proposer. The transition to `applied` and its audit record commit in the same
  transaction or atomic batch as the business write: it applies at most once, and a failed write leaves it `approved`.
  On a transaction the apply is serializable and compares the target inside it; in an atomic batch `batchGuard` checks do.

## Whose rights

`resolveIdentity` answers `{ request, enforceAbac, authorizationFactRevalidator? }` for a stored identity, or `null` when it
has no rights left. `enforceAbac` is a required key: that identity's write enforcer, or an explicit `null` meaning the
application uses none. A missing or malformed value, and a `null` while the caller of `apply` carries an enforcer, MUST be
refused as a configuration error. The held operation and each approver check MUST use only the resolved values for these
three. Members of the operation environment while applying:

| Members                                                                                             | Whose                   |
|-----------------------------------------------------------------------------------------------------|-------------------------|
| `request`, `enforceAbac`, `authorizationFactRevalidator`                                             | the proposer's, resolved |
| `persistence`, `runtimeCapabilities`, `services`, `signal`, `deadline`, `executionBudget`, `nestingDepth` | the applier's      |
| `auditSink`, `auditSinkFactory`, `outboxSinkFactory`, `auditSanitizer`, `maskingKey`, `requireMutationPlan`, `strictEffectTyping`, `onCommittedEffectFailure`, the tracing span | the applier's |
| `applyGrant`                                                                                        | issued by the service   |

The applier's members are deployment infrastructure, so `persistence` and the sinks MUST NOT be narrowed to the applying
person's own rights. The idempotency receipt of `apply` is the applier's, and MUST commit in the
transaction or atomic batch of the held change, never with the checks before it. Idempotency, audit of the decision and the
request's correlation and cancellation stay with the applier. While proposing, the held operation is authorized in the
caller's environment, enforcer included: the caller is the proposer.

## Refusal of other paths

An operation that declares `approval` MUST be refused unless the run carries the apply grant: an object the framework issued,
bound to operation key, tenant, input digest and approval id, usable once. A forged, copied, serialized or cast value is not
a grant. Nested, composed, job and workflow invocations get none. An entity with `approval: "required"` refuses generated
create, update and delete routes at definition time, and repository writes and batch write commands in any operation without a
grant. The approval tables themselves are written only by the service. Writes outside an operation are out of scope.

## Audit and errors

`approval.proposed`, `approval.approved`, `approval.rejected`, `approval.withdrawn`, `approval.applied` and the operation's
own record carry `metadata.approvalId` and `metadata.correlationId`. Held values appear only as the operation's own audit
declaration records them. Another tenant's proposal answers exactly as a missing one (`NOT_FOUND`).

## Storage

`approval_proposals` and `approval_decisions` (PostgreSQL 0018, MySQL 0020, D1 0019). Retention deletes closed and expired
proposals only.

## API keys

A proposal keeps the restriction of a key that made or decided it. Apply MUST run the held operation under that restriction, MUST refuse an identity resolved without it, and MUST refuse unless `authorityRevalidator.verifyApiKey` confirms every such key.
