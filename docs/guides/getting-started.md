# Getting started

This guide takes you from an empty folder to a running, tested API: a small multi-tenant task list on Hono and PostgreSQL where every member sees and changes only their own tasks. You will declare an entity, wire persistence, serve CRUD routes behind a trusted session and an ownership policy, add one custom operation, apply the framework's migrations, run the server and test it.

Every code block comes from a runnable application in this repository, [`examples/hono-postgres`](../../examples/hono-postgres), and `npm run verify:examples` fails if a block drifts from it. [`examples/cloudflare-d1`](../../examples/cloudflare-d1) is the same application on Cloudflare Workers and D1; [the last section](#on-cloudflare-workers-and-d1) lists what differs.

## Before you start

- Node.js 22 or later, and PostgreSQL 16 or later that you can create a database in (`docker run -d -p 5432:5432 -e POSTGRES_PASSWORD=postgres postgres:16` is enough).
- The `@xonava` packages are on npmjs.org; [installing the packages](installing.md) lists the peer dependencies by adapter.
- Xonava is experimental (`0.x`): pin exact versions, as the install commands below do, and read [known limitations](../KNOWN-LIMITATIONS.md) before you adopt it.

## Or start from the starter

`xonava init` writes the project this guide builds, so you can run it first and read the rest of the guide against the files it made. The commands are not part of the walkthrough's code blocks, which stay copies of the example.

```sh
npx xonava init shop --database pg
cd shop
npm install
cp .env.example .env   # Windows: copy .env.example .env; then set DATABASE_URL in .env
npm run migrate
npm start
```

`--database mysql` writes the MySQL version and `--database d1` the Cloudflare Worker one. To add an entity later, `xonava generate entity invoices --field title:string --dir shop` writes its table, migration and test; the [CLI reference](../reference/cli.md#starting-a-project-and-generating-an-entity) lists what it leaves for you to wire by hand.

## 1. Create the project

```sh
mkdir tasks-api && cd tasks-api
npm init -y
npm pkg set type=module
```

Install the framework, its peers and the runtime libraries:

<!-- install: hono-postgres dependencies -->
```sh
npm install --save-exact @hono/node-server @xonava/adapters @xonava/core drizzle-orm hono pg zod
```

<!-- install: hono-postgres devDependencies -->
```sh
npm install --save-dev --save-exact @types/pg @xonava/testing vitest
```

`@xonava/core` has no dependencies. `@xonava/adapters` needs `drizzle-orm` and, for the pieces you use, `pg` and `hono`. Install TypeScript and Node's types too (`npm install --save-dev --save-exact typescript @types/node`), and use a strict `tsconfig.json`. The framework's types assume these options:

<!-- example: hono-postgres/tsconfig.json -->
```json
{
  "compilerOptions": {
    "target": "ES2024",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "lib": ["ES2024"],
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "verbatimModuleSyntax": true,
    "skipLibCheck": true,
    "noEmit": true,
    "types": ["node"]
  },
  "include": ["src", "test", "vitest.config.ts"]
}
```

Import only what a package lists in its `exports` (for example `@xonava/core/domain`, `@xonava/adapters/drizzle-pg`). The [package exports](../reference/package-exports.md) page lists them; a path into `dist` or `src` is not public and can change in any release.

The finished project has this layout. You will create each file in turn:

```text
migrations/0001_tasks.sql       your own tables
src/task.ts                     the table and the entity
src/authorization.ts            the ABAC catalog, the ownership policy and the adapter dependencies
src/session.ts                  the trusted session and the route bindings
src/completeTask.ts             the custom operation and its HTTP handler
src/app.ts                      persistence and routes, as a Hono app
src/migrate.ts                  applies the framework's migrations, then yours
src/server.ts                   starts the app on Node
test/tasks.test.ts              tests against a real database
```

## 2. Declare an entity

An entity is one definition that drives validation, persistence, authorization and the routes. `defineDrizzleEntity` derives it from a Drizzle table: the fields from the columns, the primary key, the tenant field (`tenantId`), the version field (`version`, used for optimistic concurrency) and strict create and update bodies from the writable columns. Start with the table.

<!-- example: hono-postgres/src/task.ts#table -->
```ts
import { boolean, integer, pgTable, text } from "drizzle-orm/pg-core"

export const taskTable = pgTable("tasks", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  ownerId: text("owner_id").notNull(),
  title: text("title").notNull(),
  done: boolean("done").notNull().default(false),
  version: integer("version").notNull(),
})
```

Then the entity:

<!-- example: hono-postgres/src/task.ts#entity -->
```ts
import { DrizzleEntityRegistry, defineDrizzleEntity } from "@xonava/adapters/drizzle-pg"
import type { VersionedEntityDescriptor } from "@xonava/core/persistence"

export const MODULE_KEY = "app.tasks"

export type Task = typeof taskTable.$inferSelect

export const registry = new DrizzleEntityRegistry()

export const tasks = defineDrizzleEntity(taskTable, {
  registry,
  moduleKey: MODULE_KEY,
  entity: { name: "task", fields: { id: { type: "uuid" } } },
  entityScope: { kind: "tenant" },
  // Members hold no capability strings; ownership is decided per row by the ABAC policy. This skips only the capability-key
  // check: the module entitlement and the ABAC action and row checks still run.
  policy: { skipCapabilityCheck: true },
  cache: false,
  audit: false,
}).definition

// The same descriptor, typed as versioned, for repositories used inside an operation.
export const taskEntity: VersionedEntityDescriptor<Task> = { ...tasks.entity, versionField: "version" }
```

What each choice does:

- `entityScope: { kind: "tenant" }` makes every read and write carry `tenantId = <the session's tenant>`. The tenant is never taken from the request body, and the create body does not accept it.
- `fields: { id: { type: "uuid" } }` validates the id, which the create route assigns, as a UUID although the column is `text`.
- `skipCapabilityCheck: true` is for entities whose users hold no capability strings. It skips only the capability-key check; module entitlement, ABAC action and row checks still run. [Ownership](ownership.md#what-skipcapabilitycheck-skips) explains exactly what is skipped.
- `cache: false` and `audit: false` keep the example small. Both are opt-in capabilities you add later without changing the entity's shape.

The `registry` records which table backs the entity; persistence reads it. [Declare an entity once](declare-an-entity-once.md) lists every derived part and the hand-written form for entities that are not one table.

Your own table needs DDL. Write it as a migration file:

<!-- example: hono-postgres/migrations/0001_tasks.sql -->
```sql
CREATE TABLE IF NOT EXISTS tasks (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  owner_id text NOT NULL,
  title text NOT NULL,
  done boolean NOT NULL DEFAULT false,
  version integer NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_tenant_owner_idx ON tasks (tenant_id, owner_id);
```

## 3. Wire persistence

Persistence is a provider built from a Drizzle database and the registry. CRUD writes also need an idempotency store: every create, update and delete requires an `Idempotency-Key` header, and the store records the key in the write's own transaction so a retry replays the first answer instead of writing twice. The store uses the framework's `idempotency_receipts` table, which the framework migrations create (step 8).

`createApp` in `src/app.ts` builds all of it. Its imports, then its persistence part:

<!-- example: hono-postgres/src/app.ts#imports -->
```ts
import { Hono } from "hono"
import { drizzle } from "drizzle-orm/node-postgres"
import type { Pool } from "pg"
import { CRUD } from "@xonava/adapters/http"
import { createHonoCrudApp, createHonoHandler } from "@xonava/adapters/hono"
import { createDrizzlePersistenceProvider, createDrizzlePgIdempotencyStore, createPgSession } from "@xonava/adapters/drizzle-pg"
import { xonavaIdempotencyReceipts } from "@xonava/adapters/drizzle-pg/schema"
import { createAdapterDeps } from "./authorization.js"
import { createCompleteTaskHandler } from "./completeTask.js"
import { createRequestNormalization, type VerifiedLogin } from "./session.js"
import { registry, tasks } from "./task.js"
```

<!-- example: hono-postgres/src/app.ts#persistence -->
```ts
const db = drizzle(options.pool)
const persistence = createDrizzlePersistenceProvider({ db, registry })
// CRUD writes record their Idempotency-Key in the write's own transaction, in the framework's receipts table.
const idempotency = <TResult>() => createDrizzlePgIdempotencyStore<TResult>(createPgSession(db), xonavaIdempotencyReceipts)
```

The `pool` is a `pg.Pool` you create and own. [Persistence setup](persistence-setup.md) covers what a provider must prove before you rely on it.

## 4. Resolve the caller: a trusted session

The framework never decides who the caller is. Your code verifies the login and hands back a trusted session: the identity, and the scope (here, the tenant) the request runs in. Nothing in the request body, query or headers can choose either. If you return nothing, a route that requires a session answers 401.

<!-- example: hono-postgres/src/session.ts#session -->
```ts
import type { FrameworkRequestNormalization } from "@xonava/adapters/server"
import type { CompiledRouteBinding, CompiledScopeResolverBinding } from "@xonava/core/bootstrap"
import { ForbiddenError, type Principal } from "@xonava/core/domain"
import { createVerifiedScopeResolution, type ScopeResolver } from "@xonava/core/security"
import { MODULE_KEY } from "./task.js"

/** What your authentication layer proves about a request: who, in which tenant. */
export interface VerifiedLogin {
  userId: string
  tenantId: string
  sessionId: string
}

// The tenant comes from the verified session, never from the request.
const tenantFromSession: ScopeResolver = {
  key: "session-tenant",
  async resolve(input) {
    const tenantId = input.sessionFacts?.tenantId
    if (typeof tenantId !== "string" || tenantId === "") throw new ForbiddenError("No tenant in the verified session")
    return createVerifiedScopeResolution("session-tenant", { kind: "tenant", tenantId })
  },
}

const resolverBinding: CompiledScopeResolverBinding = {
  key: "session-tenant",
  definitionVersion: 1,
  resolver: tenantFromSession,
  allowedTargetKinds: ["tenant"],
}

const ROUTES = {
  list: { method: "GET", path: "/tasks", mutation: false },
  detail: { method: "GET", path: "/tasks/:id", mutation: false },
  create: { method: "POST", path: "/tasks", mutation: true },
  update: { method: "PATCH", path: "/tasks/:id", mutation: true },
  delete: { method: "DELETE", path: "/tasks/:id", mutation: true },
  complete: { method: "POST", path: "/tasks/:id/complete", mutation: true },
} as const

function routeBinding(action: keyof typeof ROUTES): CompiledRouteBinding {
  const route = ROUTES[action]
  return {
    routeKey: `tasks.${action}`,
    definitionVersion: 1,
    transport: "http",
    method: route.method,
    pathTemplate: route.path,
    exposure: "authenticated",
    operationKey: `${MODULE_KEY}.${action}`,
    scopeResolution: { kind: "resolver", resolverKey: "session-tenant", allowedTargetKinds: ["tenant"] },
    anonymousPrincipal: { allowed: false },
    inputPolicy: {},
    outputPolicy: {},
    mutation: { allowed: route.mutation },
    authorizationPlanKey: MODULE_KEY,
  }
}

export function createRequestNormalization(
  verifyLogin: (request: Request) => Promise<VerifiedLogin | undefined>,
): FrameworkRequestNormalization {
  return {
    routeBindings: {
      list: routeBinding("list"),
      detail: routeBinding("detail"),
      create: routeBinding("create"),
      update: routeBinding("update"),
      delete: routeBinding("delete"),
      complete: routeBinding("complete"),
    },
    resolverBindings: new Map([[resolverBinding.key, resolverBinding]]),
    // The only place that decides who the caller is. Return undefined and the route answers 401.
    async resolveTrustedSession({ request }) {
      const login = await verifyLogin(request)
      if (!login) return undefined
      const member: Principal = {
        id: login.userId,
        kind: "human",
        authentication: {
          kind: "authenticated",
          method: "password",
          authenticatedAt: new Date().toISOString(),
          sessionId: login.sessionId,
        },
      }
      return {
        identity: { actor: member, subject: member },
        scope: { kind: "tenant", tenantId: login.tenantId },
        resolverFacts: { tenantId: login.tenantId },
      }
    },
    async resolveAdmissionEvidence() {
      const now = new Date().toISOString()
      return {
        grantId: "member-session",
        purpose: "task-management",
        reason: "authenticated member",
        issuedAt: now,
        policy: {
          policyKey: MODULE_KEY,
          policyVersion: 1,
          policyDigest: "task-management",
          evaluatedAt: now,
          authorizationModel: "continuous",
        },
      }
    },
  }
}
```

`verifyLogin` is yours: a session cookie, a JWT, your identity provider. The tenant reaches the framework through `resolverFacts`, which only `resolveTrustedSession` can set. Route bindings are written out by hand here to keep the example short; larger applications take them from compiled route plans (`@xonava/core/bootstrap`).

## 5. Write the ownership policy

Authorization is ABAC: policies are data, a bundle is built per request from the policies and the trusted context, and the bundle denies by default. A policy may only name fields and actions that the module's catalog lists, so start there.

<!-- example: hono-postgres/src/authorization.ts#catalog -->
```ts
import { createAbacBundle, defineAbacModule, type AbacPolicy } from "@xonava/core/domain"
import type { FrameworkAdapterDeps } from "@xonava/adapters/server"
import type { AbacPolicyProvider } from "@xonava/core/security"
import type { IdempotencyPort } from "@xonava/core/events"
import { MODULE_KEY } from "./task.js"

export const ACTIONS = ["read", "create", "update", "delete", "complete"]

export const tasksCatalog = defineAbacModule({
  moduleKey: MODULE_KEY,
  actions: ACTIONS,
  capabilities: [],
  // Every field a policy names must be listed here.
  fields: {
    id: { key: "id", type: "identifier", operators: ["equals"] },
    ownerId: { key: "ownerId", type: "identifier", operators: ["equals"] },
    title: { key: "title", type: "string", operators: ["equals"] },
    done: { key: "done", type: "boolean", operators: ["equals"] },
    version: { key: "version", type: "number", operators: ["equals"] },
  },
})
```

The ownership rule is one allow policy: a member may do any of the actions on a row whose `ownerId` is their own user id.

<!-- example: hono-postgres/src/authorization.ts#policy -->
```ts
// A member may act on a task only when they own it. Nothing else is allowed: a bundle denies by default.
export const ownTasksPolicy: AbacPolicy = {
  source: { policyId: "members-own-tasks", scopeType: "tenant_default" },
  moduleKey: MODULE_KEY,
  effect: "allow",
  priority: 10,
  payload: {
    actions: ACTIONS,
    capabilities: [],
    conditions: {
      version: 2,
      systemScope: {
        logic: "AND",
        conditions: [{ field: "ownerId", operator: "equals", userAttr: "user.id" }],
      },
      userFilters: { logic: "AND", conditions: [] },
    },
  },
}

// In production the provider reads your policy store. It is called on every request.
const policyProvider: AbacPolicyProvider = {
  async resolve() {
    return [ownTasksPolicy]
  },
}

/** The verified bundle for one member of one tenant: policies validated against the catalog and bound to a digest. */
export function tasksBundle(member: { userId: string; tenantId: string }) {
  return createAbacBundle({ provider: policyProvider, mode: "tenant", moduleKey: MODULE_KEY, catalog: tasksCatalog, context: member })
}
```

The condition `ownerId equals user.id` is compiled into the SQL of every list, detail, update and delete, so another member's rows are not filtered after the fact: they are never read. A create is checked against the row it would write, so a member cannot create a task for someone else.

The adapter dependencies connect the policy to the request. `resolveAbacBundle` runs on every request with the context built from your trusted session; `resolveModuleAuthorizationFacts` supplies entitlements only (which module and actions this tenant has enabled), never decisions.

<!-- example: hono-postgres/src/authorization.ts#adapter-deps -->
```ts
export function createAdapterDeps(idempotency: <TResult>() => IdempotencyPort<TResult>): FrameworkAdapterDeps {
  return {
    // Cookie-less bearer sessions need no CSRF check. Add yours if you authenticate with cookies.
    assertValidCsrf: () => undefined,
    // CRUD writes need an Idempotency-Key; the store records the key in the write's own transaction.
    createIdempotencyPort: idempotency,
    async resolveAbacBundle({ moduleKey, context }) {
      if (moduleKey !== MODULE_KEY || context.scope.kind !== "tenant") return null
      // The user comes from the trusted session, never from the request.
      return tasksBundle({ userId: context.identity.subject.id, tenantId: context.scope.tenantId })
    },
    // Entitlements only: which module, actions and capabilities this tenant has. The decision is the bundle's.
    resolveModuleAuthorizationFacts: ({ moduleKey }) => ({
      enabledModuleKeys: [moduleKey],
      enabledModuleActions: { [moduleKey]: ACTIONS },
      enabledModuleCapabilities: {},
    }),
  }
}
```

Returning `null` from `resolveAbacBundle` for anything you cannot vouch for makes the route answer 403. [Ownership](ownership.md) goes deeper: field projection, write allowlists and what each of the four protection layers covers.

## 6. Serve CRUD routes

Bring the dependencies, the session and persistence together into one `runtime`, then mount the routes. `CRUD(entity, runtime)` returns list, detail, create, update and delete handlers over standard `Request` and `Response` objects; `createHonoCrudApp` mounts them on Hono.

<!-- example: hono-postgres/src/app.ts#runtime -->
```ts
const runtime = {
  adapterDeps: createAdapterDeps(idempotency),
  requestNormalization: createRequestNormalization(options.verifyLogin),
  scope: { scope: "tenant" },
  createPersistence: () => persistence,
  // The entity declares `cache: false`, so no cache adapter is ever asked for.
  getCacheAdapter: () => Promise.reject(new Error("The example runs without a cache")),
} as const
```

<!-- example: hono-postgres/src/app.ts#crud-routes -->
```ts
// list, detail, create, update and delete under /tasks
app.route("/tasks", createHonoCrudApp(CRUD(tasks, runtime), adapter))
```

| Route | What the framework enforces |
| --- | --- |
| `GET /tasks`, `GET /tasks/:id` | The tenant and ownership predicates are part of the query. Another member's task answers 404, which does not reveal that it exists. |
| `POST /tasks` | Requires `Idempotency-Key`. The body is validated strictly (unknown fields are refused) and the new row must satisfy the policy. |
| `PATCH /tasks/:id`, `DELETE /tasks/:id` | Require `Idempotency-Key` and `If-Match` with the version you read; a stale version answers 409. The write carries the tenant, ownership and version conditions itself. |

[Express and Fastify bindings](../../packages/adapters/README.md) work the same way, and the Fetch handlers run anywhere a `Request` does.

## 7. Add an operation

CRUD covers creating, reading, changing and deleting rows. A business action, here "complete a task", is an operation: a declared unit with its own authorization, atomicity and idempotency policy. This one reads the task as the member sees it, checks that the member may run `complete` on that row, and changes one field in one atomic batch.

<!-- example: hono-postgres/src/completeTask.ts#operation -->
```ts
import { z } from "zod"
import { createFrameworkWriteHandler } from "@xonava/adapters/http"
import type { FrameworkAdapterDeps, FrameworkRequestNormalization } from "@xonava/adapters/server"
import { ConflictError, createAbacAuthorizer, ForbiddenError, NotFoundError, type RequestContext } from "@xonava/core/domain"
import { createOperation, type OperationAuthorizationPort } from "@xonava/core/operation"
import { createTenantScopedPersistenceProvider, updateCommand, type PersistenceProvider } from "@xonava/core/persistence"
import { createUnrestrictedMutationPlan } from "@xonava/core/security"
import { MODULE_KEY, taskEntity, type Task } from "./task.js"

export interface CompleteTaskInput {
  /** The task as the member sees it: loaded through their tenant-scoped persistence before the operation starts. */
  existing: Task
}

// The member must hold the `complete` action on THIS row (the ownership policy), and may write the `done` field only.
function authorizeCompletion(deps: FrameworkAdapterDeps): OperationAuthorizationPort<CompleteTaskInput> {
  return {
    async authorize({ operation, input }) {
      const request = operation.request
      if (request?.scope.kind !== "tenant") return { allowed: false, reason: "A tenant-scoped session is required" }
      const bundle = await deps.resolveAbacBundle({ moduleKey: MODULE_KEY, context: request })
      if (!bundle) throw new ForbiddenError("ABAC authorization bundle unavailable")
      // Throws ForbiddenError for a task the member does not own, and for a policy that does not grant `complete`.
      createAbacAuthorizer(bundle).assertWrite({
        action: "complete",
        existing: input.existing,
        record: { ...input.existing, done: true },
        changedFields: ["done"],
      })
      // The decision is made above, row by row, so the plan constrains nothing else: it only limits the written fields.
      return {
        allowed: true,
        plan: createUnrestrictedMutationPlan({ identity: request.identity, scope: request.scope, writableFields: new Set(["done"]) }),
      }
    },
  }
}

export function createCompleteTask(deps: FrameworkAdapterDeps) {
  return createOperation<CompleteTaskInput, Task>({
    key: `${MODULE_KEY}.complete`,
    kind: "mutation",
    // Completing twice is harmless, so the operation takes no Idempotency-Key.
    idempotency: { mode: "forbidden" },
    // One atomic batch: a transaction on PostgreSQL, a single D1 batch on Cloudflare.
    atomicity: { kind: "atomic-batch" },
    commands: "semantic",
    authorization: authorizeCompletion(deps),
    prepare({ input }) {
      const { existing } = input
      return {
        commands: [
          updateCommand({
            entity: { name: taskEntity.name, primaryKey: "id", versionField: "version", tenantField: "tenantId", fields: Object.keys(taskEntity.fields) },
            id: existing.id,
            values: { done: true },
            // The write applies only to the version that was read; a concurrent change makes the whole batch fail.
            expectedVersion: existing.version,
          }),
        ],
        result: { ...existing, done: true, version: existing.version + 1 },
        verify({ commandResults }) {
          const [updated] = commandResults as [{ affectedRows?: number; meta?: { changes?: number } } | undefined]
          if ((updated?.affectedRows ?? updated?.meta?.changes) !== 1) throw new ConflictError("This task was changed by someone else. Reload and try again.")
        },
      }
    },
  })
}

export function createCompleteTaskHandler(args: {
  adapterDeps: FrameworkAdapterDeps
  requestNormalization: FrameworkRequestNormalization
  createPersistence: (context: RequestContext) => PersistenceProvider
}) {
  return createFrameworkWriteHandler({
    adapterDeps: args.adapterDeps,
    requestNormalization: args.requestNormalization,
    scope: { scope: "tenant" },
    moduleKey: MODULE_KEY,
    action: "complete",
    skipCapabilityCheck: true,
    runtimeCapabilities: { deferredExecution: false, cache: false },
    createPersistence: args.createPersistence,
    validation: {
      params: z.object({ id: z.string().uuid() }).strict(),
      body: z.object({}).strict(),
    },
    definition: createCompleteTask(args.adapterDeps).definition,
    // Another tenant's task is simply not found: the persistence is scoped to the session's tenant.
    resolveExistingRecord: async ({ validated, context }) => {
      if (context.scope.kind !== "tenant") throw new ForbiddenError("A tenant-scoped session is required")
      const persistence = createTenantScopedPersistenceProvider(args.createPersistence(context), context.scope.tenantId)
      const task = await persistence.repository<Task>(taskEntity).findById((validated.validatedParams as { id: string }).id)
      if (!task) throw new NotFoundError("Task not found")
      return task
    },
    resolveInput: async ({ existing }) => {
      if (!existing) throw new NotFoundError("Task not found")
      return { existing }
    },
  })
}
```

Points worth knowing:

- **`complete` is its own action.** A business action is a domain verb granted separately in the catalog and in policies; it never implies `update`. A member who may update a title is not thereby allowed to complete the task unless a policy says so.
- **Mutations need an authorization decision.** The authorizer returns a plan; `createUnrestrictedMutationPlan` states explicitly that row access was decided above and limits the writable fields to `done`.
- **The batch is semantic.** `updateCommand` is plain data the framework validates, constrains with the plan and hands to the database adapter, which applies it atomically: as one transaction on PostgreSQL and as one `batch` on D1, which has no interactive transactions. The same operation therefore runs on both databases unchanged. [Create an operation](create-an-operation.md) lists the other shapes (standard transactional, reads).
- **No idempotency key.** `idempotency: { mode: "forbidden" }` rejects a key on this route. Operations that must not repeat declare `required` or `derived` instead.

Mount the route next to the CRUD routes:

<!-- example: hono-postgres/src/app.ts#operation-route -->
```ts
app.post("/tasks/:id/complete", createHonoHandler(createCompleteTaskHandler(runtime), adapter))
```

## 8. Run the framework migrations

The framework keeps its own state in tables of your database: idempotency receipts today, and jobs, workflows, the outbox and more when you use them. Its migrations ship in `@xonava/adapters`, and its schema migrator applies the missing ones in order, under a lock, and never touches your own tables. The application's migrations stay a separate step of yours. `migrate` runs the framework's first and then `migrations/0001_tasks.sql`. See [apply the migrations first](upgrading.md#apply-the-migrations-first) for what each framework file adds.

<!-- example: hono-postgres/src/migrate.ts#migrate -->
```ts
import { readdir, readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createPgSchemaMigrator } from "@xonava/adapters/migrate"
import type { Pool } from "pg"

const appMigrations = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations")

/**
 * Applies the framework's own migrations with its migrator (the same one `xonava migrate apply` runs), then this
 * application's. The migrator takes a lock, applies only what is missing and never touches your tables.
 * `schema` is where everything lives (default `public`); the connection's `search_path` must name it for the application's table.
 */
export async function migrate(pool: Pool, schema = "public"): Promise<void> {
  const result = await createPgSchemaMigrator({ pool, schema }).apply()
  if (result.failed !== undefined) throw new Error(`framework migration ${result.failed.id} failed: ${result.failed.message}`)
  if (!result.applied && result.remaining.length > 0) throw new Error(`framework schema not applied: ${result.reason ?? "refused"}`)
  const files = (await readdir(appMigrations)).filter((name) => name.endsWith(".sql")).sort()
  for (const file of files) await pool.query(await readFile(join(appMigrations, file), "utf8"))
}
```

The example wraps it in a one-file command (`src/migrateCli.ts`, run as `npm run migrate`). Your own migrations are plain SQL files you keep under version control; apply later releases' framework migrations by running the migrator again. [Persistence setup](persistence-setup.md) and [known limitations](../KNOWN-LIMITATIONS.md) say what each release adds.

The migrator is the same one the operations command line runs. Once you add it to an operations config as `schema: createPgSchemaMigrator({ pool })` (see the [CLI reference](../reference/cli.md#framework-schema-commands)), `xonava migrate status` shows what is applied, `xonava migrate apply --yes` applies the rest in a deployment step (add `--dry-run` first to see the plan), and `xonava doctor` checks that the wiring matches the database: the schema is current, the audit sink exists, and the persistence provider can do what your entities and operations need. `doctor` only reads. Run the CLI with a database user that may create tables, and give the application's runtime user less.

## 9. Run it

<!-- example: hono-postgres/src/server.ts -->
```ts
import { existsSync } from "node:fs"
import { serve } from "@hono/node-server"
import pg from "pg"
import { createApp } from "./app.js"
import type { VerifiedLogin } from "./session.js"

// Reads .env when there is one (copy .env.example to .env); a variable already set in the shell wins.
if (existsSync(".env")) process.loadEnvFile(".env")

// Demo authentication only: three members of two tenants, picked by bearer token. Replace it with your own session check
// (a cookie, a JWT, your identity provider). Whatever it returns is trusted, so it must verify the caller.
const demoMembers: Record<string, VerifiedLogin> = {
  "alice-token": { userId: "alice", tenantId: "acme", sessionId: "demo-1" },
  "bob-token": { userId: "bob", tenantId: "acme", sessionId: "demo-2" },
  "carol-token": { userId: "carol", tenantId: "globex", sessionId: "demo-3" },
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
const app = createApp({
  pool,
  // Send this to your logging or error tracking; the response to the client stays a generic envelope.
  reportError: (error) => console.error(error),
  async verifyLogin(request) {
    const token = request.headers.get("authorization")?.replace(/^Bearer /, "")
    return token === undefined ? undefined : demoMembers[token]
  },
})

const port = Number(process.env.PORT ?? 3000)
serve({ fetch: app.fetch, port }, () => console.log(`listening on http://localhost:${port}`))
```

Create a database, apply the migrations and start the server:

```sh
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/tasks
createdb tasks
npm run migrate
npm start
```

Create a task as Alice, then ask for the list as Bob:

```sh
ALICE=alice-token BOB=bob-token
curl -s -X POST localhost:3000/tasks \
  -H "authorization: Bearer $ALICE" -H 'content-type: application/json' -H 'idempotency-key: first-task' \
  -d '{"ownerId":"alice","title":"Write the guide"}'
# {"id":"<uuid>","tenantId":"acme","ownerId":"alice","title":"Write the guide","done":false,"version":1}

curl -s localhost:3000/tasks -H "authorization: Bearer $BOB"
# {"rows":[],"rowCount":0,"page":1,"pageSize":10}

curl -s -X POST localhost:3000/tasks/<uuid>/complete -H "authorization: Bearer $ALICE" -H 'content-type: application/json' -d '{}'
# {"id":"<uuid>","tenantId":"acme","ownerId":"alice","title":"Write the guide","done":true,"version":2}
```

Bob's list is empty and Bob's `complete` on Alice's task is refused (403), although both are in the same tenant. Carol, in another tenant, cannot find the task at all (404).

## 10. Test it

Test against a real database: ownership is enforced in SQL, and a stand-in would not prove it. The tests in `test/tasks.test.ts` start the app on a throwaway schema (they need `DATABASE_URL`, and fail rather than skip without it) and call it through `app.request`, with no network. Start with the helpers:

<!-- example: hono-postgres/test/tasks.test.ts#http-helpers -->
```ts
let keys = 0
function call(as: string | undefined, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return app.request(path, {
    method,
    headers: {
      ...(as === undefined ? {} : { authorization: `Bearer ${as}` }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      // The complete operation forbids an Idempotency-Key; every CRUD write requires one.
      ...(method === "GET" || path.endsWith("/complete") ? {} : { "idempotency-key": `key-${++keys}` }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

type TaskJson = { id: string; ownerId: string; tenantId: string; title: string; done: boolean; version: number }
async function createTask(as: string, title: string): Promise<TaskJson> {
  const response = await call(as, "POST", "/tasks", { ownerId: as, title })
  if (response.status !== 201) throw new Error(`${response.status} ${await response.text()}`)
  return (await response.json()) as TaskJson
}
```

The ownership test is the one that matters most: it fails if the policy ever stops holding.

<!-- example: hono-postgres/test/tasks.test.ts#ownership-test -->
```ts
it("keeps a member's list, detail, update and delete to their own tasks", async () => {
  const mine = await createTask("alice", "alice only")
  const list = (await (await call("bob", "GET", "/tasks")).json()) as { rows: TaskJson[] }
  expect(list.rows.map((row) => row.id)).not.toContain(mine.id)
  expect((await call("bob", "GET", `/tasks/${mine.id}`)).status).toBe(404)
  expect((await call("bob", "PATCH", `/tasks/${mine.id}`, { title: "mine now" }, { "if-match": "1" })).status).toBe(404)
  expect((await call("bob", "DELETE", `/tasks/${mine.id}`, undefined, { "if-match": "1" })).status).toBe(404)
  expect(((await (await call("alice", "GET", `/tasks/${mine.id}`)).json()) as TaskJson).title).toBe("alice only")
})
```

The policy itself needs no database. `@xonava/testing/abac` exports `expectAbacDecision`, which asserts a decision for a verified bundle and, when it fails, prints the full explanation: which policies matched, which one decided, which fields were refused.

<!-- example: hono-postgres/test/tasks.test.ts#policy-test -->
```ts
describe("ownership policy", () => {
  it("lets a member act on their own task and refuses everything on someone else's", async () => {
    const own = { id: "t1", tenantId: "acme", ownerId: "alice", title: "x", done: false, version: 1 }
    const bundle = await tasksBundle({ userId: "alice", tenantId: "acme" })
    for (const action of ["read", "update", "delete", "complete"]) {
      expectAbacDecision({ bundle, action, record: own, write: false }, { allowed: true })
    }
    expectAbacDecision({ bundle, action: "complete", record: { ...own, ownerId: "bob" }, write: false }, { allowed: false })
  })
})
```

Run the suite:

```sh
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/tasks_test
createdb tasks_test
npm test
```

`@xonava/testing` also holds the contract suites that adapter authors run against a persistence provider, cache or object store (see [writing and testing adapters](writing-and-testing-adapters.md)). Your application needs those only if you write your own adapter.

## On Cloudflare Workers and D1

[`examples/cloudflare-d1`](../../examples/cloudflare-d1) is this application on a Worker. Only the code that touches the database or the runtime differs; `src/authorization.ts`, `src/session.ts` and `src/completeTask.ts` are identical files (`npm run verify:examples` checks it).

| Step | PostgreSQL | D1 |
| --- | --- | --- |
| Table | `pgTable` from `drizzle-orm/pg-core` | `sqliteTable` from `drizzle-orm/sqlite-core`; `done` is `integer("done", { mode: "boolean" })` |
| Entity and provider | `@xonava/adapters/drizzle-pg` | `@xonava/adapters/drizzle-d1`, with the idempotency and mutation assertion tables (below) |
| Writes | One interactive transaction | One atomic `batch`. The provider needs `mutationAssertionTable` (and `idempotencyAssertionTable`), or it refuses updates and deletes before any I/O |
| Entry point | `serve({ fetch: app.fetch })` on Node | `export default { fetch(request, env) }`; the database is `env.DB` |
| Migrations | Files applied with `pg` | The same reference files, one statement per line, with `db.exec` |
| Run | `npm start` | `npm run dev` (Miniflare with a local D1 database), or deploy the bundle with `wrangler` |
| Test | `app.request` against PostgreSQL | The bundled Worker on Miniflare, through `dispatchFetch` |

Its persistence part is the only one that changes in `createApp`:

<!-- example: cloudflare-d1/src/app.ts#persistence -->
```ts
const db = drizzle(options.db)
const persistence = createDrizzlePersistenceProvider({
  db,
  registry,
  // D1 has no interactive transactions: a write commits as one atomic batch that also records the idempotency receipt.
  idempotencyTable: xonavaIdempotencyReceipts,
  idempotencyAssertionTable: xonavaIdempotencyAssertions,
  mutationAssertionTable: xonavaIdempotencyAssertions,
})
// CRUD writes record their Idempotency-Key in the framework's receipts table.
const idempotency = <TResult>() => createDrizzleD1IdempotencyStore<TResult>(createDrizzleD1Adapter(db).repository, xonavaIdempotencyReceipts)
```

## Where to go next

- [Ownership for non-staff users](ownership.md): field projection, write allowlists and what `skipCapabilityCheck` skips
- [Build a standalone application without tenants](standalone-application.md): platform scope, fixed route scope, ABAC, jobs and workflows
- [Serve your API docs and guard the contract](serve-api-docs.md): serve the OpenAPI document and a docs page behind one opt-in, and fail CI on an undeclared breaking change
- [Store uploaded files without orphans](durable-uploads.md): reservation, upload, finalize and cleanup across the database and the object store
- [Fill a form with data from another module](supporting-reads.md): a read-only supporting endpoint admitted by the parent action
- [Declare an entity once](declare-an-entity-once.md): every part `defineDrizzleEntity` derives, and the hand-written form
- [Create an operation](create-an-operation.md), [persistence setup](persistence-setup.md), [understand errors](understanding-errors.md)
- [Installing the packages](installing.md) and, if you work on the framework itself, [CONTRIBUTING.md](../../CONTRIBUTING.md)
