# The `xonava` CLI

`xonava` is the operations command line for jobs, workflows and outbox deliveries. It ships in `@xonava/adapters` (the `xonava` bin and the `@xonava/adapters/cli` subpath) and has no dependencies beyond Node 22: arguments are parsed with `node:util`. Core stays zero-dependency; the actions themselves live in [`@xonava/core/admin`](../spec/admin.md) and are runtime-neutral.

The CLI never talks to a database. It loads a config module that exports your composed application (its stores, operation environment, operator identity and authorization), and runs each command as an operation through those. Your authorization policies decide, your stores' fencing applies, and the action is audited.

## The config module

```ts
// xonava.ops.config.ts (compiled to .js; the CLI imports it with `import()`)
import { defineOperationsConfig } from "@xonava/core/admin"
import { bindPgAdminPorts } from "@xonava/adapters/drizzle-pg" // or bindMySqlAdminPorts from ".../drizzle-mysql"

const app = await composeApplication() // your own composition root

export default defineOperationsConfig({
  environment: app.operationEnvironment,          // persistence, audit sink, clock, ... (no request)
  operator: (request) => app.operatorRequest(request), // a complete request context for `request.route`
  authorize: ({ action, operation }) => app.policies.decideAdmin(action, operation), // your policy, not the CLI's
  // Each group is built over the operation's own transaction, so a change and its audit record commit together.
  jobs: bindPgAdminPorts(({ session, pool }) => { const jobs = createDrizzleJobStore(session, app.jobStoreConfig); return { store: jobs, admin: jobs, retention: jobs, progressRetention: new DrizzlePgJobProgressStore(pool) } }),
  workflows: bindPgAdminPorts(({ pool }) => { const store = new DrizzlePgWorkflowStore(pool); return { store, admin: store, signalRetention: store, registry: app.workflowRegistry } }),
  outbox: bindPgAdminPorts(({ pool }) => { const store = createDrizzlePgOutboxStore(new PgAtomicRecordBackend({ pool, table: "outbox_delivery_records", encodeKey: app.outboxKey })); return { store, admin: store, retention: store } }),
  defaultTimeoutMs: 60_000,
})

// Optional: release connections so the process can exit.
export async function close() { await app.shutdown() }
```

- The default export is the config, or a (sync or async) function returning it.
- `operator` is called once per action with the operation key (`xonava.admin.<action>`), the route to bind, a request id, the run's abort signal and its deadline. Return a complete, valid request context; it is never cached.
- `authorize` decides every action. A command that changes data is a mutation, so it must return a mutation authority plan (`createUnrestrictedMutationPlan` or your own); a read may return a read plan. A denied command exits 3 and the store is never called.
- The PostgreSQL, MySQL and D1 job, workflow and outbox stores implement the admin ports; a port a command needs but the config omits makes that command fail with a configuration error.
- `bindPgAdminPorts` and `bindMySqlAdminPorts` build the stores over the operation's transaction, so commands that change data are atomic with their audit record. D1 has no interactive transactions: give its ports with `atomicBatchAdminPorts({ store, admin, ..., batch: createD1JobAdminBatch(...) })` and the retry, cancel (jobs) and prune commands for jobs and outbox records run as one atomic D1 batch with their audit record (your authorization plan must list `D1_ADMIN_WRITABLE_FIELDS` as writable; a D1 prune changes at most 49 rows per run). `workflows cancel`, `jobs prune-progress`, `workflows prune-signals` and `outbox prune-table` stay refused on D1 (exit 6) before anything is touched, as does every change through `staticAdminPorts(...)`, which serves list and get only. A binding must be cheap and free of side effects.

Point the CLI at the module with `--config <path>` or `XONAVA_CONFIG`.

## Commands

Global flags: `--config <module>`, `--json`, `--timeout <duration>` (`500ms`, `30s`, `15m`, `2h`, `7d`), `--help`. `--yes` confirms a command marked **confirm**; without it the command is refused (exit 2) before anything runs.

| Command | Flags | Notes |
|---|---|---|
| `jobs list` | `--status`, `--type`, `--scope`, `--limit`, `--cursor`, `--include-payload` | newest first |
| `jobs get <job-id>` | `--scope`, `--include-payload` | |
| `jobs retry <job-id>` | `--scope`, `--yes` | **confirm**; only `failed` and `dead_letter` jobs |
| `jobs cancel <job-id>` | `--scope`, `--reason`, `--force`, `--yes` | **confirm**; a job whose lease is live needs `--force` |
| `jobs prune` | `--older-than`, `--limit`, `--max-batches`, `--yes` | **confirm**; finished jobs older than the window |
| `jobs prune-progress` | `--limit`, `--max-batches`, `--yes` | **confirm** |
| `workflows list` | `--status`, `--type`, `--scope`, `--limit`, `--cursor`, `--include-variables` | |
| `workflows get <instance-id>` | `--include-variables` | Shows `parentId`, `childKey`, `depth` and the instance's children (key, id, status, outcome) |
| `workflows retry <instance-id>` | `--yes` | **confirm**; reopens compensation of a `compensation_failed` instance |
| `workflows cancel <instance-id>` | `--yes` | **confirm** |
| `workflows migrate <instance-id>` | `--to-version`, `--yes` | **confirm**; moves an instance without a live lease to a newer registered definition version through the registry's upcasters; needs `registry` in the workflow ports ([definition pinning](../spec/workflow.md#definition-pinning-normative)) |
| `workflows prune-signals` | `--older-than`, `--limit`, `--max-batches`, `--yes` | **confirm** |
| `outbox list` | `--status`, `--scope-id`, `--limit`, `--cursor`, `--include-payload` | |
| `outbox get <message-id>` | `--scope-id`, `--include-payload` | |
| `outbox retry <message-id>` | `--scope-id`, `--yes` | **confirm**; only `dead_lettered` deliveries; there is no outbox cancel |
| `outbox prune` | `--ttl`, `--limit`, `--max-batches`, `--yes` | **confirm**; published delivery records |
| `outbox prune-table` | `--older-than`, `--limit`, `--max-batches`, `--yes` | **confirm**; delivered rows of the outbox table |

Scopes: for jobs `--scope` is `tenant:<id>`, `platform` or `system` (a tenant operator is restricted to its own tenant); for workflows it is `tenant:<id>`, `platform:<key>`, `system:<key>` or `application:<key>`; outbox deliveries are filtered by `--scope-id` (`fscope:v1:...`).

## Output and exit codes

Text output is a table or `key: value` lines. With `--json` exactly one JSON document is written to stdout, always ending in a newline:

```json
{"ok":true,"action":"jobs.retry","exitCode":0,"result":{"applied":true}}
{"ok":false,"exitCode":3,"error":{"code":"FORBIDDEN","message":"..."}}
```

| Code | Meaning |
|---|---|
| 0 | done |
| 1 | unexpected failure, or a prune stopped by an error |
| 2 | usage or validation, including a missing `--yes` |
| 3 | denied by the application's authorization |
| 4 | not found |
| 5 | not applied (the target was not in a state the change applies to) or conflict (for example a leased job without `--force`) |
| 6 | configuration (the config module, a missing port, a missing audit sink) |
| 7 | deadline exceeded |
| 8 | the operation pipeline reports a step failing after its transaction committed; do not retry blindly, `result` carries the outcome. A failed audit write is exit 1 and changes nothing |
| 130 | interrupted |

## Cancellation and deadlines

`SIGINT` (Ctrl-C) aborts the running command: nothing starts after it, a prune stops between batches and reports how far it got, and the exit code is 130. A second Ctrl-C exits at once. The deadline is `--timeout`, else the config's `defaultTimeoutMs`, else 60 seconds.

## Safety notes

- Retrying a job keeps the execution authority stored when it was enqueued; the operator's authority is never attached to it.
- Cancelling a leased job fences its worker out (its later writes are rejected) but does not undo what the worker already did.
- The change and its audit record commit in one transaction on PostgreSQL and MySQL (one atomic batch on D1): if the audit write fails, the change is rolled back and the command fails (exit 1). A denied command is not audited, as for every operation of the core pipeline.
- A prune runs one batch per transaction (at most `--limit` rows, at most `--max-batches` batches), and each batch writes its own audit record. A failure or Ctrl-C stops it at a batch boundary: batches already done stay deleted and audited, the failing batch changed nothing, and the command reports how far it got (exit 1 for a failure, 130 for an interrupt). Run it again to continue. On D1 a prune is one atomic batch of at most 49 rows with one audit record (`--max-batches` has no effect); the result reports `moreRemaining`, so run it again until it is false.
