# Use events, jobs, and workflows

Define stable event/job/workflow names and versions, register them before readiness, and persist durable payloads only through registered codecs. Append outbox events in the business transaction. Consumers use inbox identity and fenced claims. Jobs use bounded retry and fenced progress. Workflows use versioned definitions, durable timers/signals, idempotent signal receipts, and explicit compensation. Test duplicate delivery, claim races, lease expiry, crash/restart, and version migration; do not assume exactly-once external side effects.

Dispatcher, retention and store limits (claim size, concurrency, idle backoff, sweep sizes, prune batches) are listed with their defaults in the [performance settings reference](../reference/performance-settings.md).

## Schedule a job from an operation

A schedule runs a registered job on a cron cadence, under the authority of the operation that created it. Create it inside a mutation operation with `createScheduleFromOperation`; the operation is authorized by the normal pipeline first, and its request, authorization plan and clock issue the schedule's authority, exactly as `captureExecutionAuthority` does for a job enqueue or a workflow start. You choose the job, payload, cadence and policies; you do not choose the identity, the scope or the authority.

```ts
import { createScheduleFromOperation } from "@xonava/core/execution"

const scheduleReport: OperationDefinition = {
  key: "reports.schedule",
  kind: "mutation",
  idempotency: { mode: "forbidden" },
  authorization,
  atomicity: { kind: "standard", mode: "required" },
  async execute({ operation, input }) {
    const { created, schedule } = await createScheduleFromOperation({
      operation,
      store: scheduleStore,          // a store built on the operation's session: PostgreSQL, MySQL or D1
      jobs: jobRegistry,             // the job definitions this application knows
      schedule: {
        id: `report-${input.reportId}`,      // the idempotency key, unique across scopes: include the tenant
        jobType: "report.build",
        jobVersion: 1,
        payload: { reportId: input.reportId },
        cronExpression: "0 3 * * *",
        timezone: "Europe/Berlin",           // default UTC
        overlapPolicy: { type: "skip" },
      },
    })
    return { scheduleId: schedule.scheduleId, created }
  },
}
```

- The schedule is created enabled, with its first occurrence at the next matching time after now. Every occurrence enqueues the job with an authority derived from the stored one (the creator's identity, the schedule's scope, causation: this schedule).
- Creating the same id again with the same definition from the same principal returns the existing schedule (`created: false`); any other request for that id is a `ConflictError`.
- The job type and version must be registered, in the schedule's scope, and the payload must pass its `decodePayload`. A bad cron expression, an unknown time zone or an expression with no future occurrence is a `ValidationError`.
- `disableScheduleFromOperation` stops a schedule of the operation's own scope. There is no enable or update: create a new id to replace one.
- A platform or system operation may create a tenant schedule by passing `scope: { kind: "tenant", tenantId }`; no operation can widen its scope.
- A schedule table without the `authority` column (migration `0009`/`0010`) refuses the create. Schedules a host writes by hand remain valid; see [known limitations](../KNOWN-LIMITATIONS.md#jobs-and-schedules).
