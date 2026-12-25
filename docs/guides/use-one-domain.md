# Use one domain on its own

You do not have to use the whole framework. Each part of `@xonava/core` is a **domain**: a small library with one job, such as rate limiting or permissions. Import the one you need and use it in any program: an Express or Hono app, a script, a job.

You never need an entity, a route or `CRUD()` for the examples on this page. Each one is a complete program for plain Node.

```sh
npm install @xonava/core @xonava/adapters
```

`@xonava/core` holds the rules and has no dependencies. `@xonava/adapters` holds ready-made stores. Some domains need to keep something, such as a counter. They ask for a **store**: an object with a few methods. Take one from `@xonava/adapters`, or write your own.

## All standalone domains

These need no database:

| Domain | Import from `@xonava/core/` | What you give it |
| --- | --- | --- |
| [Permissions](permissions-on-their-own.md) | `abac` | A catalog, policies and the user |
| [Rate limit](#rate-limit) | `rate-limit` | A counter store, a key, a limit |
| [Cache](#cache) | `cache` | A cache store |
| [Quota](#quota) | `quota` | A usage store, a limit |
| [Resilience](#resilience) | `resilience` | The call to protect and a policy |
| [Rules](#rules) | `rules` | A list of rules and the facts |
| [Business calendar](#business-calendar) | `business-calendar` | Working hours and holidays |
| [Feature flags](#feature-flags) | `feature-flags` | A provider that knows the flags |
| [Secrets](#secrets) | `secrets` | A provider, such as the environment or Vault |
| [Encryption](#encryption) | `encryption` | A source of keys |
| [Serialization](#serialization) | `serialization` | A value |
| [Telemetry](#telemetry) | `telemetry` | A place to send events |
| [Health](#health) | `health` | The results of your checks |
| [Query checks](#query-checks) | `query` | A filter, a sort, a page |
| [Live updates](#live-updates) | `live` | A message bus |

These also need a database, its adapter and the framework's tables. Their own guides show how:

| Domain | Import from `@xonava/core/` | Guide |
| --- | --- | --- |
| Events, outbox, audit, idempotency | `events` | [Events and workflows](events-and-workflows.md) |
| Jobs and schedules | `execution` | [Events and workflows](events-and-workflows.md) |
| Workflows | `workflow` | [Events and workflows](events-and-workflows.md) |
| Files | `storage`, `object-store` | [Durable uploads](durable-uploads.md) |
| Notifications | `notifications` | [Notifications](notifications.md) |
| Webhooks | `webhooks` | [Webhooks](webhooks.md) |
| Service accounts and API keys | `machine-identity` | [Machine identity](machine-identity.md) |
| Approvals | `approval` | [Approvals](approvals.md) |
| Number sequences, history of a row | `sequence`, `temporal` | [Export reference](../reference/package-exports.md) |

## Rate limit

Allows a number of calls in a period, then refuses.

```ts
import { checkRateLimit } from "@xonava/core/rate-limit"
import { InMemoryRateLimitStore } from "@xonava/adapters/cache"

const store = new InMemoryRateLimitStore()
const login = () => checkRateLimit({ store, key: "login:ada", limit: 2, windowMs: 60_000 })

console.log((await login()).allowed) // true
console.log((await login()).remaining) // 0
console.log((await login()).allowed) // false
```

| Setting | Default | Range |
| --- | --- | --- |
| `limit` | none, required | a whole number from 1 |
| `windowMs` | none, required | a whole number of milliseconds from 1 |
| `algorithm` | `fixed-window` | `fixed-window`, `sliding-window`, `token-bucket` (the store must support it) |
| `cost` | 1 | a whole number from 1 |
| `failureMode` | `fail-closed` | `fail-open` only together with `consistency: "best-effort"` |

## Cache

Keeps an answer so that the next caller does not wait for it. A **tag** is a label on answers, so you can clear a group of them.

```ts
import { CacheService } from "@xonava/core/cache"
import { InMemoryCacheAdapter } from "@xonava/adapters/cache"

const cache = new CacheService({ adapter: new InMemoryCacheAdapter(), defaultTtlMs: 30_000 })
let loads = 0
const price = () => cache.getOrSet("price:42", async () => { loads += 1; return 9.5 }, ["prices"])

await price()
console.log(await price(), loads) // 9.5 1
await cache.invalidateTag("prices")
console.log(await price(), loads) // 9.5 2
```

| Setting | Where | Meaning |
| --- | --- | --- |
| `defaultTtlMs` | the service | How long an answer is kept, in milliseconds |
| fourth argument of `getOrSet` | one call | The same, for this answer |
| `maxEntryBytes` | fifth argument of `getOrSet` | A larger answer is returned and not stored |
| `maxInFlight` | the service | How many different answers may be loading at once; default 1000 |

Put the user or tenant in the key when the answer depends on them. The cache cannot know that.

## Quota

A quota counts use over a longer time, for example API calls per month. This domain has the contract and the checks; you supply the store.

```ts
import { encodeQuotaSubject, validateQuotaDecision, validateQuotaRequest, type QuotaPort } from "@xonava/core/quota"

// One process only. In production, count in your database.
const used = new Map<string, number>()
const quota: QuotaPort = {
  async consume(input) {
    const request = validateQuotaRequest(input)
    const key = `${request.quotaKey}:${encodeQuotaSubject(request.subject)}`
    const before = used.get(key) ?? 0
    const allowed = before + request.amount <= request.limit
    const total = allowed ? before + request.amount : before
    used.set(key, total)
    return validateQuotaDecision(request, { allowed, used: total, remaining: Math.max(request.limit - total, 0), resetAt: Date.now() + request.windowMs })
  },
}

const exportRows = (amount: number) => quota.consume({ quotaKey: "rows", subject: { scope: { kind: "tenant", tenantId: "t1" } }, amount, limit: 100, windowMs: 86_400_000 })
console.log((await exportRows(80)).remaining) // 20
console.log((await exportRows(30)).allowed) // false
```

## Resilience

Protects a call to another service: a time limit, retries, and a **circuit breaker**, which stops calling a service that keeps failing.

```ts
import { withResilience } from "@xonava/core/resilience"

let calls = 0
const rate = await withResilience(
  { timeoutMs: 2_000, retry: { maxAttempts: 3, backoffMs: 10 } },
  { kind: "read" },
  async () => {
    calls += 1
    if (calls < 3) throw new Error("busy")
    return 1.08
  },
)
console.log(rate, calls) // 1.08 3
```

The second argument says what the call does. A change that is not safe to repeat (`non-idempotent-mutation`) is never retried.

| Setting | Default | Range |
| --- | --- | --- |
| `timeoutMs` | no limit | up to 7 days |
| `retry.maxAttempts` | no retry | 1 to 100 |
| `retry.backoffMs` | 100 | up to 7 days |
| `circuitBreaker`, `bulkhead` | off | See Advanced |

## Rules

Business rules as data, with versions and dates, instead of `if` statements.

```ts
import { compileRuleSet, evaluateRuleSet } from "@xonava/core/rules"

const discounts = compileRuleSet({
  key: "discounts",
  version: 1,
  conflictResolution: { kind: "highest-priority", onPriorityTie: "error" },
  rules: [
    { key: "large-order", version: 1, priority: 1, when: { kind: "condition", field: "total", op: "gte", value: 100 }, actions: [{ percent: 5 }] },
    { key: "gold", version: 1, priority: 2, when: { kind: "condition", field: "tier", op: "eq", value: "gold" }, actions: [{ percent: 10 }] },
  ],
})

const result = evaluateRuleSet(discounts, { total: 250, tier: "gold" }, new Date())
console.log(result.actions[0]?.percent) // 10
```

## Business calendar

Working days, opening hours and deadlines in any time zone. More in the [calendar guide](business-calendar.md).

```ts
import { createBusinessCalendar } from "@xonava/core/business-calendar"

const day = [{ start: "09:00", end: "17:00" }]
const calendar = createBusinessCalendar({
  calendars: { support: { weekly: { monday: day, tuesday: day, wednesday: day, thursday: day, friday: day }, holidays: ["2026-12-25"] } },
})
const options = { calendarKey: "support", timeZone: "Europe/Berlin" }

console.log(await calendar.isBusinessDay(new Date("2026-12-25T10:00:00Z"), options)) // false
const due = await calendar.addWorkingTime(new Date("2026-12-24T15:00:00Z"), 2 * 3_600_000, options)
console.log(due.toISOString()) // 2026-12-28T09:00:00.000Z
```

## Feature flags

Asks a provider whether a feature is on, and checks the answer. The provider can be your own table or an OpenFeature client.

```ts
import { createGuardedFeatureFlagProvider } from "@xonava/core/feature-flags"

const betaTenants = new Set(["t1"])
const flags = createGuardedFeatureFlagProvider({
  async evaluate(key, { scope }) {
    const on = key === "new-checkout" && scope.kind === "tenant" && betaTenants.has(scope.tenantId)
    return { key, value: on, reason: "tenant list", evaluatedAt: new Date() }
  },
})

const flag = await flags.evaluate("new-checkout", { scope: { kind: "tenant", tenantId: "t1" } })
console.log(flag.value) // true
```

A flag is not a permission. Use [permissions](permissions-on-their-own.md) to decide who may do something.

## Secrets

Your code names a secret. The provider finds the value: from the environment here, from Vault or AWS in production ([secrets guide](secrets.md)).

```ts
import { secretReference } from "@xonava/core/secrets"
import { createEnvSecretProvider } from "@xonava/adapters/secrets"

const secrets = createEnvSecretProvider({ keys: { mail: "MAIL_PASSWORD" }, source: { MAIL_PASSWORD: "example" } })
const mail = await secrets.resolve(secretReference("env", "mail"))
console.log(mail.value) // example
```

In a real program pass `source: process.env`. Only the names listed in `keys` can be read.

## Encryption

Encrypts single values with a key per tenant. A value is tied to its row and field, so a copy in another row cannot be read.

```ts
import { createFieldEncryption, type FieldKey } from "@xonava/core/encryption"

// For a first try only. In production, take the keys from a secret store with createSecretFieldKeys.
const key: FieldKey = { id: "k1", material: crypto.getRandomValues(new Uint8Array(32)) }
const encryption = createFieldEncryption({ keys: { currentKey: async () => key, keyById: async () => key } })

const session = encryption.session()
const place = { entity: "customer", field: "iban", tenantId: "t1", recordId: "c1" }
const stored = await session.encrypt(place, "DE00 1234")
console.log(stored.includes("1234")) // false
console.log(await session.decrypt(place, stored)) // DE00 1234
```

More in the [field encryption guide](field-encryption.md).

## Serialization

Writes the same data as the same text every time, whatever the order of its keys. Use it to compare, sign or hash data.

```ts
import { canonicalJsonString, canonicalSha256Hex } from "@xonava/core/serialization"

console.log(canonicalJsonString({ b: 1, a: 2 })) // {"a":2,"b":1}
console.log(canonicalSha256Hex({ b: 1, a: 2 }) === canonicalSha256Hex({ a: 2, b: 1 })) // true
```

## Telemetry

Sends events to your logging system. A failing receiver never breaks your code.

```ts
import { emitTelemetry, explicitlySafeTelemetryAttributes, type TelemetryPort } from "@xonava/core/telemetry"

const telemetry: TelemetryPort = {
  emit(event) {
    console.log(event.name, event.attributes.count) // import.done 3
  },
}
emitTelemetry(telemetry, { name: "import.done", severity: "info", timestamp: new Date(), attributes: explicitlySafeTelemetryAttributes({ count: 3 }) })
```

For OpenTelemetry see [observability](observability.md).

## Health

Turns the results of your checks into one answer for a load balancer.

```ts
import { aggregateHealth } from "@xonava/core/health"

const checkedAt = new Date()
const report = aggregateHealth(
  [{ key: "process", status: "healthy", critical: true, checkedAt }],
  [{ key: "database", status: "healthy", critical: true, checkedAt }, { key: "mail", status: "unhealthy", critical: false, checkedAt }],
)
console.log(report.ready, report.status) // true degraded
```

Only a failed check with `critical: true` makes the application not ready.

## Query checks

Refuses a query that is too large before it reaches your database.

```ts
import { compileQueryBudget, validateQueryPlan } from "@xonava/core/query"

const budget = compileQueryBudget({ maxSortFields: 1 })
validateQueryPlan({ sort: [{ field: "name", direction: "asc" }] }, budget)
try {
  validateQueryPlan({ sort: [{ field: "name", direction: "asc" }, { field: "age", direction: "asc" }] }, budget)
} catch {
  console.log("refused") // refused
}
```

## Live updates

Tells other parts of your system that something changed. The message says what changed, not the new data.

```ts
import { createInMemoryLiveBus } from "@xonava/core/live"

const bus = createInMemoryLiveBus()
const stop = await bus.subscribe((scope, messages) => {
  console.log(scope, messages[0]?.topic) // tenant-1 orders
})
await bus.publish("tenant-1", [{ topic: "orders", kind: "changed" }])
await stop()
```

To reach browsers, see [live updates](live-updates.md).

## Advanced

### What an import loads

Node loads every file an import refers to, used or not. Each domain therefore imports the single files it needs. The build checks this: `scripts/verification/loadedFilesBudget.json` holds the largest number of files each import may load, and `npm run verify:architecture` fails when one grows. To see the reason for each file:

```sh
node scripts/verification/loadedFiles.mjs ./cache
```

The same check bundles one small program per domain and fails when code of another domain ends up in it. Importing a domain starts nothing: no timer, no connection, no global state.

### When a store fails

- **Rate limit** refuses the call. With `consistency: "best-effort"` and `failureMode: "fail-open"` it lets the call through. A limit that protects a login should stay closed.
- **Cache** loads the value as if it was not cached. With `correctnessCritical: true` it reports the failure instead of an answer that may be old.
- **Feature flags** report an error. They never guess a value. Catch it and use your own default.
- **Telemetry** failures are ignored.

### More than one process

The in-memory stores of this page count and remember in one process. With two processes, a limit of 100 becomes 200, and clearing a tag clears it in one of them. Use a shared store then: see [scaling](scaling.md). The quota example also has a race between processes, because it reads and then writes. A real store does both in one database statement.

### Circuit breaker and bulkhead

Both remember earlier calls, so create one of each per service and pass them to every call: `withResilience(policy, semantics, work, { breaker, bulkhead })`, with `createCircuitBreaker` and `createBulkhead` from the same import. A **bulkhead** limits how many calls run at once.

### Errors

Every domain throws the same error classes. `ConfigurationError` means your settings are wrong and tells you the fix. `ValidationError` means the input is wrong. They live in `@xonava/core/domain`; see [understanding errors](understanding-errors.md).
