import { createFencingToken, fencingResource, type FencingToken } from "@xonava/core/domain"

/** The fence a store hands out for the claim `owner`/`token` on one resource (test helpers; stores create the real ones). */
export const jobFence = (id: string, owner = "worker-1", token = "claim-1"): FencingToken => createFencingToken(fencingResource("job", id), owner, token)
export const scheduleFence = (id: string, owner = "worker-1", token = "claim-1"): FencingToken => createFencingToken(fencingResource("schedule", id), owner, token)
export const workflowFence = (id: string, owner = "worker-1", token = "claim-1"): FencingToken => createFencingToken(fencingResource("workflow", id), owner, token)
