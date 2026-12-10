# Operator actions

> Status: normative for the operator-action surface added in 0.7.0. It extends [execution](execution.md), [workflow](workflow.md), [events](events.md) and [operations](operations.md); it adds no new persistence format.

An operator action lists, inspects, retries, cancels or prunes jobs, workflow instances and outbox deliveries on behalf of a human or a tool (the `xonava` CLI is one). Operator actions are operations: they use the application's own ports, authorization and audit trail, and have no path of their own to the data.

## Actions

| Group | Reads | Changes (need confirmation) |
|---|---|---|
| jobs | `jobs.list`, `jobs.get` | `jobs.retry`, `jobs.cancel`, `jobs.prune`, `jobs.prune-progress` |
| workflows | `workflows.list`, `workflows.get` | `workflows.retry`, `workflows.cancel`, `workflows.prune-signals` |
| outbox | `outbox.list`, `outbox.get` | `outbox.retry`, `outbox.prune`, `outbox.prune-table` |

An action is a plain object with an `action` name and the fields of that action. An implementation MUST validate it before anything runs and MUST refuse, with a validation failure, an unknown action, an unknown or missing field, a malformed value, and a changing action whose `confirm` is not exactly `true`. Confirmation is part of the action, not of a front end: a caller that omits it is refused whatever tool it is.

## Authorization and identity

1. Every action runs as an operation under an operator identity that the application resolves (a complete request context bound to the operation key `xonava.admin.<action>`). The tool MUST NOT invent an identity.
2. The application's authorizer decides for each action. A changing action is a mutation: the authorizer MUST return a strict mutation authority plan, and a forged, copied or serialized plan is refused like any other. A read MAY return a read plan, which projects the returned fields.
3. A denied action MUST NOT reach a store. The pipeline's own failure (forbidden, unauthorized) is what the caller sees.
4. A tenant operator reaches only its own tenant: jobs of another tenant, and workflow instances and outbox deliveries of another scope, are not found, and a list that asks for another scope is forbidden. A platform or application operator names the scope it administers.

## Semantics of the changes

| Action | Applies to | Effect | Otherwise |
|---|---|---|---|
| `jobs.retry` | `failed`, `dead_letter` | `pending`, attempts reset, due now, lease and result cleared; the stored last error and the stored execution authority are kept (never the operator's) | not applied (`INVALID_STATE`) |
| `jobs.cancel` | any job that has not finished | `cancelled`, lease and claim cleared | not applied |
| `workflows.retry` | `compensation_failed` with compensation left | `compensating`, attempt budget reset, no timer, no lease; failure and stack kept | not applied |
| `workflows.cancel` | a workflow the store can cancel | the store's `cancel` | not applied |
| `outbox.retry` | `dead_lettered` | `pending`, attempt reset, claim cleared; last failure kept | not applied, or conflict when the delivery is unknown |

- **Fencing.** A job change is one compare-and-set on status and scope. A requeue never touches a job a worker holds. Cancelling a job whose lease is live requires `force` and, when applied, clears the lease and claim token, so the former owner's fenced writes lose; work the owner already did is not undone. A workflow reopen is a compare-and-set on the revision the store read; a terminal instance holds no lease, so no worker is raced. An outbox requeue is one atomic transition against the current record.
- **Not applied** is a result, not an error: `{ applied: false, reason, status? }` carries the stable reason and the status that refused the change; nothing changed.
- **Pruning** goes through the retention ports and the retention runner with the same validation of windows as scheduled retention, bounded by the action's deadline and `maxBatches`, and stops between batches when cancelled.
- **Listing** is ordered and cursor-paged: jobs newest first by id, workflow instances and outbox deliveries ascending by key. A page is at most 200 rows. Payloads, workflow variables and delivery payloads are returned only when asked for; claim tokens and stored authority are never returned.

## Audit and failure

A changing action writes an audit record (`admin.<action>`) in the operation's own transaction, and the store write runs in that same transaction: both commit, or neither does. A read audits best effort when a sink exists.

- **How the stores join.** The config gives each group of ports as a binding (`{ joinsOperationTransaction, bind(persistence) }`). The runner binds the ports once per action to the persistence that action's operation runs on. The PostgreSQL and MySQL adapters build their stores over the operation's transaction (`bindPgAdminPorts`, `bindMySqlAdminPorts`); a store that keeps its own transaction nests it as a savepoint in the operation's, so an error rolls both back. The shim fails closed: outside the operation's transaction (the read binding) a store's begin, commit or rollback throws a `ConfigurationError`, and any transaction-control statement it does not map (isolation levels, `SAVEPOINT`, `RELEASE`, `ROLLBACK TO`, `SET TRANSACTION`, and so on) is refused instead of being run raw. A failed audit write therefore leaves the job, workflow or outbox row as it was.
- **Atomic-batch ports (D1).** A binding made by `atomicBatchAdminPorts` does not join a transaction; its `batch` planners (`createD1JobAdminBatch`, `createD1WorkflowAdminBatch`, `createD1OutboxAdminBatch`) read the row an action changes and return semantic atomic-batch commands, which the operation pipeline constrains with the authorization plan, appends the audit record to, and runs as one D1 batch (`executeSemanticAtomicBatch`). Each command is a compare-and-set pinned to what the planner read (job status, attempts, lease owner, claim token and scope; workflow and outbox record revision). A command that matches no row fails the guard row's CHECK on expected against actual affected rows, D1 rolls the whole batch back (no audit record, no change), and the runner plans the action again from the new state, up to `MAX_BATCH_ATTEMPTS` (4) times. A lost race therefore reports "not applied" as on PostgreSQL and MySQL; only a conflict that persists is reported as a conflict, with nothing written. A planner that finds the change not applicable returns no commands, and the not-applied result is audited like any other. Cancelling a leased job with `force` clears the lease owner and claim token in the same compare-and-set, so the worker is fenced out exactly as on PostgreSQL and MySQL; on D1 a job claimed after the read is not cancelled without `force` (PostgreSQL has a small read-then-write window there). Because the commands are constrained by the plan, the plan's `writableFields` must include `D1_ADMIN_WRITABLE_FIELDS`, and a plan predicate is ANDed into every compare-and-set (a plan that excludes the row aborts every attempt and writes nothing).
- **D1 prune.** Candidates are read first (bounded by `--limit` and by the batch: two statements per delete plus the audit record, so 49 rows of 100 statements) and deleted by key in one batch with the audit record, each delete guarded on its still-prunable condition (jobs: terminal and older than the window; outbox records: the revision read). A row that changed meanwhile aborts the batch, which is planned again, so a changed row is never deleted. The result is one batch (`moreRemaining` is true when the bound stopped it; run again). Job prune also deletes the execution history that fits; the rest is left to the store's orphan sweep. The cutoff uses the operation clock.
- **Fail closed.** A binding that does not join the operation's transaction and plans no batch (`staticAdminPorts`: any store with its own connection) serves reads, and every action that changes data through it is refused with a configuration error before anything is touched. On D1, `workflows.cancel` (a multi-row side effect that cannot be guarded against a concurrent signal) and `jobs.prune-progress`, `workflows.prune-signals`, `outbox.prune-table` (prunability depends on another table's row) have no planner and are refused the same way. Atomic-batch ports under a provider with interactive transactions are refused too, since the stores are not on that transaction. An action is never run unaudited or with its change committed apart from its audit record. A provider without interactive transactions refuses mutations of ports that plan no batch.
- **Pruning** runs all of its batches in the one transaction, so `--limit` and `--max-batches` bound the transaction, and a cancelled, timed-out or failed prune (including a failed audit write) deletes nothing.
- **Committed-effect failures.** Nothing in this module commits a change and then fails, so it never reports a change as applied after a failure. Exit code 8 remains only for a failure the operation pipeline itself marks as committed (a step after the transaction committed).
- **Denials are not audited.** The core pipeline authorizes before it opens the transaction and builds an audit record only for an operation that ran; a denied operation of any kind raises `ForbiddenError` and leaves no audit record. Admin actions behave the same: a denied action is not audited, and neither port nor transaction is touched.

## Deadlines and cancellation

Each action has a deadline (the configuration default or the caller's) and an abort signal. Both are checked before the store is called, between prune batches, and by drivers that honour them. A run cut short before a change leaves nothing changed; a prune that is cut short reports how far it got (`stoppedBy`).
