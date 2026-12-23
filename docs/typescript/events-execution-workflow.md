# Events, execution, and workflow APIs

`@xonava/core/events` exposes event/envelope/version/consumer registries plus audit, idempotency, inbox/outbox, and lease contracts. `@xonava/core/execution` exposes job/schedule registries, retry, progress, dispatch, and fingerprints. `@xonava/core/workflow` exposes definitions, registry, state machine, context, dispatcher, errors, version, and store.

Register versioned definitions before dispatch. Store implementations come from certified adapters. Handle stale claim/version errors as concurrency outcomes, not generic retries. Workflow durable values are bounded; use `defineWorkflow` and `createWorkflowRegistry`, then dispatch only with a fenced `WorkflowStore`. Workflow steps receive `executionSignal`, `deadline`, and `assertLease`; observe cancellation and re-fence immediately before external effects. `dispatchWorkflows` defaults to a 30-second step timeout (hard maximum five minutes), serializes lease renewal, and bounds claim batches. Do not perform non-idempotent external work under an assumption of exactly-once delivery.

**Definition pinning (always on since 0.8.0; the `pinning` option was removed and is refused).** Register every live version of a workflow type in one registry: `dispatchWorkflows` runs each instance on the definition version stored with it and is never upcast by the dispatcher; one whose version the worker does not register is handed back (`deferred`) and never run on another version. Start instances with `startRegisteredWorkflow({ store, registry }, input)`, which refuses an unregistered version or step. An instance moves to a newer version only through `planWorkflowMigration` and the store's `migrateVersion`, which the operator action `workflows.migrate` (`xonava workflows migrate <instance-id> --to-version <n> --yes`) wraps with authorization and audit: it upcasts the variables through the registry's upcasters, refuses a downgrade, a missing upcaster, a target that does not define the current step and an authority that does not allow the target version, and applies as a compare-and-set that a worker's claim beats. See [workflow](../spec/workflow.md#definition-pinning-normative) and [Upgrading to 0.8.0](../guides/upgrading.md#upgrading-to-080-workflow-definition-pinning).

## Idempotency retention

The PostgreSQL, MySQL and D1 idempotency stores implement `IdempotencyRetentionPort`. Nothing is deleted unless you call `prune`. Run it on a schedule, for example from a job:

```ts
import { MAX_IDEMPOTENCY_LEASE_MS } from "@xonava/core/events"

const { deleted } = await idempotencyStore.prune({
  retention: { completedTtlMs: 7 * 24 * 60 * 60 * 1000, abandonedTtlMs: MAX_IDEMPOTENCY_LEASE_MS },
  limit: 1000,
})
```

- `completedTtlMs` is the deduplication window: once a completed key is pruned, the same request runs again instead of replaying. Choose it to cover the longest time a client may retry.
- `abandonedTtlMs` must be at least `MAX_IDEMPOTENCY_LEASE_MS` (24 hours, the longest lease), or `prune` throws `ConfigurationError`.
- Business-committed and poisoned reservations are never deleted. Times use the database clock.
- One call deletes at most `limit` rows (default 1000, at most 10000). Call it again while `deleted` equals the limit. Calls are safe to repeat and to run concurrently with each other and with requests.
- A completed row without `completed_at` (written before that column existed) is never pruned.

## Delivery record retention

The fenced outbox and inbox stores on PostgreSQL, MySQL and D1 implement `OutboxRetentionPort` and `InboxRetentionPort`. As with idempotency, nothing is deleted unless you call `prune`:

```ts
import { MIN_INBOX_PROCESSED_TTL_MS } from "@xonava/core/events"

await outboxStore.prune({ publishedTtlMs: 24 * 60 * 60 * 1000 })
await inboxStore.prune({ processedTtlMs: 30 * 24 * 60 * 60 * 1000, limit: 1000 })
```

- **Outbox:** only `published` records older than `publishedTtlMs` are deleted. Appending the same message id later starts a new delivery.
- **Inbox:** only `processed` records older than `processedTtlMs` are deleted, and `processedTtlMs` must be at least `MIN_INBOX_PROCESSED_TTL_MS` (seven days). The processed record is the consumer's deduplication memory: choose a retention longer than any redelivery your broker can make.
- Pending, claimed, retry-scheduled and dead-lettered records are never deleted. Times use the database clock.
- One call deletes at most `limit` records (default 1000, at most 10000), and calls are safe to repeat and to run concurrently with deliveries.
- A custom `AtomicRecordBackend` without `prune` makes `prune` throw `ConfigurationError`.

## Audit retention

Audit sinks only append. To delete old audit rows, create a retention store over the same table and call `prune` on a schedule:

```ts
import { createDrizzlePgAuditRetention } from "@xonava/adapters/drizzle-pg"

const auditRetention = createDrizzlePgAuditRetention(db, auditTable)
await auditRetention.prune({ olderThanMs: 400 * 24 * 60 * 60 * 1000, limit: 1000 })
```

- Rows whose `createdAt` is older than `olderThanMs` by the database clock are deleted, at most `limit` per call (default 1000, at most 10000). Calls are safe to repeat and to overlap.
- The table needs an `id` column and a `createdAt` column: a timestamp on PostgreSQL, a datetime or timestamp on MySQL (with the UTC session every MySQL store requires; the shipped `outbox` table has `created_at` since `0012`), and on D1 ISO-8601 UTC text as `toISOString()` writes it, epoch milliseconds, or a drizzle integer timestamp. Another column type is refused when the store is created.
- Audit records are evidence. Choose `olderThanMs` from your compliance obligations; there is no default retention and nothing is deleted unless you call `prune`.

## Guard row retention

A D1 atomic batch that updates or deletes, or that commits an idempotency key, writes a guard row to `idempotency_assertions`: the batch fails and rolls back when the guard does not hold. Nothing reads a guard row afterwards, and no statement used to delete one. The D1 adapter stamps each guard with `created_at_ms` (migration `0012`), and `createDrizzleD1AssertionRetention` deletes the old ones:

```ts
import { createDrizzleD1AssertionRetention } from "@xonava/adapters/drizzle-d1"
import { xonavaIdempotencyAssertions } from "@xonava/adapters/drizzle-d1/schema"

const assertionRetention = createDrizzleD1AssertionRetention(db, xonavaIdempotencyAssertions)
const { deleted } = await assertionRetention.prune({ olderThanMs: 24 * 60 * 60 * 1000, limit: 1000 })
```

- The retention runner calls it through `assertionRetentionPrune(assertionRetention, { olderThanMs })`, named `assertions` by default.
- `olderThanMs` must be a positive safe integer, and `limit` is at most 10000 (default 1000), validated with the audit prune's rules when you build the prune.
- Rows written before `0012` are NULL, and the prune treats them as expired like any old row.
- A prune never changes the outcome of a batch in flight: the batch reads its guard only in its own statement group and the ownership fence reads `idempotency_receipts`. Integration tests prune every guard row and overlap prunes with running batches, and every batch still commits or fails as it would have.
- The table has no primary key, so the prune addresses rows by `rowid`; use a rowid table (the shipped table is one).

## Schedule failure backoff

When `materializeDueSchedules` fails to materialize a claimed schedule, it keeps the failing occurrence and records the failure with a retry time: the schedule is not claimed again before it. The delay counts consecutive failures. After the n-th failure in a row it is

```text
min(maxDelayMs, initialDelayMs * 2^(n-1))
```

with the default `failureBackoff` of `{ initialDelayMs: 5_000, maxDelayMs: 15 * 60_000 }` (5 s, 10 s, 20 s, ... up to 15 minutes). The time between failures plays no part. `scheduleFailureBackoffDelayMs(n, backoff)` computes the same delay.

```ts
import { materializeDueSchedules } from "@xonava/core/execution"

await materializeDueSchedules({ scheduleStore, jobStore, workerId, failureBackoff: { initialDelayMs: 1_000, maxDelayMs: 60_000 } })
```

- The count lives on the schedule row in `failure_count` (`integer NOT NULL DEFAULT 0`) and reaches the dispatcher as `ScheduleClaim.consecutiveFailures`. The store increments it in the same fenced write that records the failure and resets it to 0 on any other advance (`fired`, `skipped`, a retired schedule). A release, a lease renewal and a lost lease leave it alone, and a worker whose claim token no longer fences the lease cannot change it.
- The counter stops at 2147483647 (`MAX_SCHEDULE_FAILURE_COUNT`) and the exponent is capped, so neither overflows.
- After you fix a failing schedule, set its `failure_count` to 0 if its next failure should start again from the initial delay; otherwise its first success resets it.
- A claim whose `consecutiveFailures` is not an integer in 0..`MAX_SCHEDULE_FAILURE_COUNT` is reported in `errors` and left to lapse with its lease; the dispatcher never guesses a delay. A custom `ScheduleStore` must return the persisted counter and follow the same increment and reset rules.

The PostgreSQL and D1 schedule stores read the column through the schedule column map, which must have a `failureCount` entry (the store refuses to start without one). Declare it on the Drizzle table you pass as `schedulesTable`:

```ts
import { integer, pgTable } from "drizzle-orm/pg-core" // D1: integer from "drizzle-orm/sqlite-core"

export const schedules = pgTable("schedules", {
  // ...the existing schedule columns
  failureCount: integer("failure_count").notNull().default(0),
})
```

The MySQL store reads and writes `failure_count` in the table named by its `tables.schedules` option. Apply the migration for your database first; see [upgrading to 0.4.0](../guides/upgrading.md#breaking-changes-in-040).

## Schedule quarantine

A schedule row whose scope cannot be decoded (a missing or unknown `scope`, a tenant schedule without a tenant, a platform or system schedule that carries one) used to make the whole claim throw, so the other schedules of the batch waited for their leases to expire. The PostgreSQL, MySQL and D1 schedule stores now set the row aside and return the rest of the batch:

- The row gets `quarantined_at` and `quarantine_reason` (`invalid_scope`), its lease is released and its previous `last_status` restored. A quarantined row is never claimed again until you clear it.
- `materializeDueSchedules` logs one warning per row (`Schedule quarantined`, with `scheduleId` and `reason` only) and returns the rows as `result.quarantined`. A store you call directly takes an `onQuarantined` callback in `claimDueSchedules`.
- After you repair the row (fix `scope`, `tenant_id` or `scope_key`), clear it. The store classes implement `ScheduleQuarantineAdmin`:

```ts
import type { ScheduleQuarantineAdmin } from "@xonava/core/execution"

const repaired = await (scheduleStore as ScheduleQuarantineAdmin).clearScheduleQuarantine("nightly-report") // true when the row was quarantined
```

A row that is cleared but still unreadable is quarantined again by the next claim. On PostgreSQL and D1 map `quarantinedAt` and `quarantineReason` in the schedule column map (the Drizzle exports of `@xonava/adapters/drizzle-pg/schema` and `/drizzle-d1/schema` already do); both columns are required since 0.5.0 (a map without them is a type error, and the store throws `ConfigurationError` at construction). MySQL needs migration `0012`. See [upgrading to 0.4.5](../guides/upgrading.md#upgrading-to-045-quarantine-and-retention-columns).

## Job retention

The PostgreSQL, MySQL and D1 job stores implement `JobRetentionPort`, and the PostgreSQL, MySQL and D1 progress stores implement `JobProgressRetentionPort`. Nothing is deleted unless you call `prune`:

```ts
import { MIN_JOB_RETENTION_MS } from "@xonava/core/execution"

await jobStore.prune({ completedTtlMs: 14 * 24 * 60 * 60 * 1000, limit: 1000 })
await jobProgressStore.prune({ limit: 1000 })
```

- Only terminal jobs (`succeeded`, `failed`, `dead_letter`, `cancelled`) whose `completedAt` is older than `completedTtlMs` are deleted, with their execution history. Pending, retrying and running jobs are never deleted. Times use the database clock.
- `completedTtlMs` must be at least `MIN_JOB_RETENTION_MS` (one day). A pruned job no longer deduplicates its idempotency key: enqueueing the same key again creates a new job.
- The progress store deletes rows whose job is missing or no longer `pending`, `retrying` or `running`; progress only resumes a runnable job. The reference PostgreSQL schema keeps no foreign key to `jobs`, and neither does D1's `job_progress`, so a job store prune that deletes a job leaves its progress row for the next progress prune. D1's progress store fences writes on the live claim of the shipped `jobs` table (status `running`, lease owner, claim token, attempt, unexpired lease).
- One call deletes at most `limit` jobs (default 1000, at most 10000), and calls are safe to repeat and to run during dispatch.

## Workflow signal retention

A signal receipt is never deleted by consumption, so a workflow's history stays auditable, and the pending receipts of an instance that becomes terminal or is cancelled used to stay forever. The PostgreSQL, MySQL and D1 workflow stores now close those receipts (`closed_at`, `closed_reason`: `terminal` or `cancelled`) in the same transaction, or D1 atomic batch, as the transition that ends the instance, and implement `WorkflowSignalRetentionPort` to delete settled receipts:

```ts
import { MIN_WORKFLOW_SIGNAL_RETENTION_MS } from "@xonava/core/workflow"

const { deleted } = await workflowStore.prune({ olderThanMs: 30 * 24 * 60 * 60 * 1000, limit: 1000 })
```

- A closed receipt is never consumed and no wait selects it; `getSignal` and `getSignalById` still return it, and its id still counts as delivered, until it is pruned. A signal that races the end of an instance is closed with it or refused: an ended instance never keeps an open receipt.
- `prune` deletes closed receipts older than the window (by `closed_at`), then consumed receipts older than the window (by `consumed_at`) unless an instance still names the receipt as the one that resumed its current step. Pending receipts of live instances are never deleted. One call deletes at most `limit` receipts in total (default 1000, at most 10000), and the window is at least `MIN_WORKFLOW_SIGNAL_RETENTION_MS` (one day).
- A pruned id is free again: delivering it to a live instance stores a new receipt. Keep the window longer than any producer retries a signal for.
- The retention runner calls it through `workflowSignalRetentionPrune(workflowStore, { olderThanMs })`.
- PostgreSQL `0011`, D1 `0011` and MySQL `0012` add the columns and indexes; apply them before you run 0.4.5 workers. See [upgrading to 0.4.5](../guides/upgrading.md#upgrading-to-045-quarantine-and-retention-columns).

## Child workflows

A step can start child workflows and wait for their result. It is opt-in: give the dispatcher `childWorkflows` (the PostgreSQL, MySQL and D1 workflow stores support it after migrations `0012`, `0014` and `0013`).

```ts
import { dispatchWorkflows, workflowChildSignalName } from "@xonava/core/workflow"

// parent step: starts "ship" in the SAME commit as this transition, then waits for its result
execute: async (context) => context.childResult
  ? { kind: "complete", variables: { shipped: context.childResult.outcome === "succeeded" } }
  : { kind: "wait", signal: workflowChildSignalName("ship"), children: [{ key: "ship", workflowType: "shipment", workflowVersion: 1, variables: { orderId } }] }

await dispatchWorkflows({ store, registry, workerId, claimLimit: 20, leaseDurationMs: 30_000, childWorkflows: { maxDepth: 4, maxChildrenPerParent: 32, maxTreeSize: 256 } })
```

- The child runs in the parent's scope with authority derived from the parent's by core (never wider, never taken from the step); `children` entries accept only `key`, `workflowType`, `workflowVersion` and `variables`.
- No child exists unless the parent's fenced commit succeeds; a retried step cannot start a child twice (the id is `wfchild:<parentId>:<key>`).
- The parent resumes with `context.childResult` (`outcome` is `succeeded`, `failed` or `cancelled`, plus the child's `variables` or `failure`). Core delivers it on the next tick through the parent's signal wait, and builds it from the child's own row.
- Cancelling the parent (or the parent failing or compensating) cancels its live children at every depth in the same transaction. A parent cannot complete while a child has not ended (`CHILD_LIVE_AT_COMPLETION`): wait for every child you start.
- Past `maxDepth`, `maxChildrenPerParent` or `maxTreeSize` (all descendants of the root) the step fails closed with `CHILD_DEPTH_EXCEEDED` / `CHILD_LIMIT_EXCEEDED` / `CHILD_TREE_LIMIT_EXCEEDED`. `xonava workflows get <id>` shows the parent and children. See the [specification](../spec/workflow.md#child-workflows-normative).

## Outbox table retention

The transactional outbox table that an outbox sink writes to is read back by your relay, not by the framework, so the framework cannot tell by itself when a row is delivered. `createDrizzlePgOutboxTableRetention`, `createDrizzleMySqlOutboxTableRetention` and `createDrizzleD1OutboxTableRetention` take the fenced outbox delivery store your relay appends to and use it as the proof:

```ts
import { createDrizzlePgOutboxTableRetention } from "@xonava/adapters/drizzle-pg"

const outboxTableRetention = createDrizzlePgOutboxTableRetention(db, outboxTable, { delivery: outboxStore })
const { deleted, undelivered } = await outboxTableRetention.prune({ olderThanMs: 24 * 60 * 60 * 1000 })
```

- Rows whose `createdAt` is older than `olderThanMs` (by the database clock) are examined oldest first, at most `limit` per call (default 1000). A row is deleted only when the delivery store reports its message as `published`; every other row is kept, so no undelivered event is lost.
- `undelivered` counts the old rows kept. If it keeps growing, your relay is behind or stuck.
- The delivery key defaults to `{ messageId: row.id, scopeId: row.idempotencyScope }`, which is how the sinks write the event identity. Pass `deliveryKey` for a table without an `idempotencyScope` column.
- Keep this retention shorter than the outbox delivery-record retention. Once a published delivery record is pruned, its outbox row can no longer be proven delivered and is kept.

## Retention runner

Nothing in the framework deletes records on its own. `createRetentionRunner` (`@xonava/core/execution`) is the opt-in way to call the `prune` methods above on a schedule. It runs on the existing job and schedule machinery, so schedule leasing and the job claim make exactly one worker run each occurrence.

```ts
import {
  assertionRetentionPrune, auditRetentionPrune, createJobRegistry, createRetentionRunner, idempotencyRetentionPrune, jobRetentionPrune, outboxRetentionPrune, workflowSignalRetentionPrune,
} from "@xonava/core/execution"

const DAY = 24 * 60 * 60 * 1000
const retention = createRetentionRunner({
  prunes: [
    jobRetentionPrune(jobStore, { completedTtlMs: 14 * DAY, limit: 1000 }),
    idempotencyRetentionPrune(idempotencyStore, { retention: { completedTtlMs: 7 * DAY, abandonedTtlMs: DAY } }),
    outboxRetentionPrune(outboxStore, { publishedTtlMs: DAY }),
    auditRetentionPrune(auditRetentionStore, { olderThanMs: 400 * DAY }),
    assertionRetentionPrune(assertionRetention, { olderThanMs: DAY }),
    workflowSignalRetentionPrune(workflowStore, { olderThanMs: 30 * DAY }),
  ],
  maxBatchesPerPrune: 20,
  maxDurationMsPerPrune: 20_000,
})
registry.register(retention.definition)
// Create a system-scope schedule for retention.jobType (default "xonava.retention") with payload {} and a cron such as "17 3 * * *".
```

- **Windows are yours.** Each prune takes its retention window explicitly and validates it with the port's own rules when you build it (for example job retention of at least a day), so a bad window fails at startup, not at 03:17. There are no default windows. Ready-made prunes exist for the job, job-progress, idempotency, outbox, inbox, outbox-table, audit, D1 guard-row and workflow signal ports; any `{ name, limit, run(limit) }` object is also a prune, which is how a custom store or a prune added later plugs in. To use one port with two windows, give each prune a distinct `name`.
- **Bounded batches.** A prune is called with its `limit` until a batch deletes fewer than `limit`. Each prune has its own budget of `maxBatchesPerPrune` batches (default 10) and `maxDurationMsPerPrune` (default 30 seconds, checked between batches, at least one batch runs), so a large backlog is drained over several runs and cannot starve the prunes after it. The job's cancellation signal also stops a run between batches.
- **Report.** `runner.run()` returns, and the job stores as its result data, `{ ok, complete, deleted, prunes }`; each prune reports `deleted`, `batches`, `stoppedBy` (`drained`, `batches`, `time`, `aborted` or `error`), `moreRemaining` (stopped on a budget while the last batch was full) and, for the outbox table prune, `undelivered`. A growing `moreRemaining` means the schedule is too infrequent or the budgets too small for your write rate.
- **One failure does not stop the rest.** A prune that throws (or reports an impossible count) is reported with its `error`, the other prunes still run, and the run is marked failed: the job fails (`maxAttempts` defaults to 1, the next occurrence retries). Calls are safe to repeat.
- **Selection.** A schedule payload `{"only":["audit"]}` runs just those prunes, so one runner can back several schedules (daily audit, hourly jobs). An unknown or repeated name fails the job instead of running something else.
- **Fails closed.** No prunes, a duplicate or malformed name, an invalid limit or window, or a non-positive budget throws `ConfigurationError` when the runner is created. The outbox table prune examines at most `limit` old rows and keeps undelivered ones, so a run ends for it as soon as a batch deletes less than `limit`; deletable rows behind a stuck undelivered one wait until it is delivered.
- The job needs the usual stored authority for its schedule (a system-scope schedule created by your trusted setup code), like any scheduled job.

## Pruning from a Worker

On Cloudflare Workers, run the prunes from your `scheduled` handler with `createRetentionRunner`; the stores' own prunes
work on D1. Add one for each feature you use: idempotency, outbox, inbox, jobs, job progress, audit, assertion rows,
workflow signals and instances, temporal and sequence. Never prune a sequence that must not restart.

Do not rely on the CLI for this. On D1 it refuses `workflows prune-instances`, `temporal prune` and `sequence prune`, and
also `jobs prune-progress`, `workflows prune-signals` and `outbox prune-table` (see the [CLI reference](../reference/cli.md)).
