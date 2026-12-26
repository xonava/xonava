// --8<-- imports
import { Hono } from "hono"
import { drizzle } from "drizzle-orm/d1"
import { createApplication } from "@xonava/adapters/http"
import { createHonoHandler } from "@xonava/adapters/hono"
import { createDrizzleD1Adapter, createDrizzleD1IdempotencyStore, createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-d1"
import { xonavaIdempotencyAssertions, xonavaIdempotencyReceipts } from "@xonava/adapters/drizzle-d1/schema"
import { createAdapterDeps } from "./authorization.js"
import { completeTask } from "./completeTask.js"
import { createRequestNormalization, type VerifiedLogin } from "./session.js"
import { registry, tasks } from "./task.js"
// --8<-- end

export interface AppOptions {
  db: D1Database
  verifyLogin: (request: Request) => Promise<VerifiedLogin | undefined>
  /** Receives unexpected errors, 5xx answers and every 401 and 403 refusal; the client only sees the sanitized response. */
  reportError?: (error: unknown) => void
}

export function createApp(options: AppOptions): Hono {
  // --8<-- persistence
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
  // --8<-- end

  // --8<-- runtime
  const runtime = {
    adapterDeps: createAdapterDeps(idempotency),
    requestNormalization: createRequestNormalization(options.verifyLogin),
    scope: { scope: "tenant" },
    createPersistence: () => persistence,
    // The entity declares `cache: false`, so no cache adapter is ever asked for.
    getCacheAdapter: () => Promise.reject(new Error("The example runs without a cache")),
  } as const
  // --8<-- end

  // --8<-- application
  const application = createApplication({
    runtime,
    // list, detail, create, update and delete under /tasks
    entities: { tasks: { definition: tasks, path: "/tasks" } },
    // POST /tasks/:id/complete
    mutations: { completeTask },
  })

  const app = new Hono()
  app.all("*", createHonoHandler(application.handle, options.reportError === undefined ? {} : { reportError: options.reportError }))
  // --8<-- end
  return app
}
