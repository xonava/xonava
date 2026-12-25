import { compositeFlows } from "./compositeFlows"
import { crudFlows } from "./crudFlows"
import type { Flow } from "./explore"
import { liveFlows } from "./liveFlows"
import { notificationFlows } from "./notificationFlows"
import { workerFlows } from "./workerFlows"

/** Every flow whose calls are broken one at a time. */
export const flows: readonly Flow[] = [...crudFlows, ...workerFlows, ...compositeFlows, ...liveFlows, ...notificationFlows]
