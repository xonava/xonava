---
"@xonava/core": patch
"@xonava/adapters": patch
---

Add the operations CLI (opt-in, additive). `xonava` lists, inspects, retries, cancels and prunes jobs, workflows and outbox deliveries through the application's own stores, authorization and audit trail.

- `@xonava/core/admin`: `defineOperationsConfig`, `createAdminRunner` and the validated operator actions. Every action runs as an operation under the operator identity the application resolves; destructive actions need `confirm: true`.
- Optional `JobAdminPort`, `WorkflowAdminPort` and `OutboxAdminPort`, implemented by the PostgreSQL, MySQL and D1 stores (`list`, `requeue`/`reopenCompensation`), with `retryWorkflowCompensation` and `requeueOutboxDelivery` as the pure transitions.
- `@xonava/adapters/cli` and the `xonava` bin: `node:util` argument parsing, `--json` output, documented exit codes, SIGINT cancellation.
