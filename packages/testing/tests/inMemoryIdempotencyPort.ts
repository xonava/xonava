import type { IdempotencyPort, TransactionalIdempotencyPort } from "@xonava/core/events"

/**
 * An in-memory idempotency port for the documentation examples. It grants every reservation and replays nothing; it exists so
 * the examples can run CRUD writes, which always need an `Idempotency-Key` and a transaction-integrated port. Production uses
 * the Drizzle idempotency store of its database.
 */
export function inMemoryIdempotencyPort<TResult>(): IdempotencyPort<TResult> {
  const port: TransactionalIdempotencyPort<TResult> = {
    acquire: async () => ({ outcome: "acquired", token: "example-token" }),
    renew: async () => undefined,
    complete: async () => undefined,
    abandon: async () => undefined,
    markCommittedInTransaction: async () => undefined,
  }
  return port
}
