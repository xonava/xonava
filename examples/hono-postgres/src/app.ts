// --8<-- imports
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
// --8<-- end

export interface AppOptions {
  pool: Pool
  verifyLogin: (request: Request) => Promise<VerifiedLogin | undefined>
  /** Receives unexpected errors, 5xx answers and every 401 and 403 refusal; the client only sees the sanitized response. */
  reportError?: (error: unknown) => void
}

export function createApp(options: AppOptions): Hono {
  // --8<-- persistence
  const db = drizzle(options.pool)
  const persistence = createDrizzlePersistenceProvider({ db, registry })
  // CRUD writes record their Idempotency-Key in the write's own transaction, in the framework's receipts table.
  const idempotency = <TResult>() => createDrizzlePgIdempotencyStore<TResult>(createPgSession(db), xonavaIdempotencyReceipts)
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

  const app = new Hono()
  const adapter = options.reportError === undefined ? {} : { reportError: options.reportError }
  // --8<-- crud-routes
  // list, detail, create, update and delete under /tasks
  app.route("/tasks", createHonoCrudApp(CRUD(tasks, runtime), adapter))
  // --8<-- end
  // --8<-- operation-route
  app.post("/tasks/:id/complete", createHonoHandler(createCompleteTaskHandler(runtime), adapter))
  // --8<-- end
  return app
}
