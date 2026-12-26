import { isAtomicBatchIdempotencyPort, isTransactionalIdempotencyPort, validateIdempotencyPrune } from "@xonava/core/events"
export const capability = [isAtomicBatchIdempotencyPort, isTransactionalIdempotencyPort, validateIdempotencyPrune]
