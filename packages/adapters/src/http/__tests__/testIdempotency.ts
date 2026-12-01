import type { IdempotencyPort } from "@xonava/core/events"
import type { SerializedResponse } from "../idempotency"
import { scriptedPort } from "./writeHandlerHarness"

/**
 * CRUD writes always require an `Idempotency-Key` and an idempotency port (the built-in operations declare
 * `idempotency: { mode: "required" }`). A suite that does not exercise replay supplies this port, which grants every reservation.
 */
export const grantingIdempotencyPort = <TResult>(): IdempotencyPort<TResult> => scriptedPort().port as unknown as IdempotencyPort<TResult>

export type { SerializedResponse }
/** A header record for a CRUD write request. */
export const KEY_HEADER = { "idempotency-key": "test-key-1" } as const
