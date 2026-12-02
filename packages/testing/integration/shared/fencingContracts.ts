import {
  inboxFencingSubject, jobFencingSubject, leaseFencingSubject, outboxFencingSubject, runFencingContractTests, scheduleFencingSubject, workflowFencingSubject,
} from "../../src/contracts/fencing.js"
import type { DeliveryDriver } from "./deliveryStoreDifferential.js"
import { inboxRecordFor, outboxRecordFor } from "./deliveryStoreDifferentialModel.js"
import type { JobStoreDifferentialDriver } from "./jobStoreDifferential.js"
import { CELLS } from "./leaseStoreDifferentialModel.js"
import type { LeaseDriver } from "./leaseStoreDifferential.js"
import { clearRows, insertRow, updateRow, type ScheduleDriver } from "./scheduleStoreDifferential.js"
import { scheduleRow } from "./scheduleStoreDifferentialScenarios.js"
import type { WorkflowStoreDriver } from "./workflowStoreDifferential.js"

const HOUR = 3_600_000

/** The shared fencing contract against a real job store (`label` names the dialect). Drivers hold stores that may be created lazily, so every access goes through the driver. */
export function defineJobFencing(label: string, driver: JobStoreDifferentialDriver): void {
  runFencingContractTests(label, [jobFencingSubject({
    get store() { return driver.store },
    reset: () => driver.reset(),
    expireLease: (jobId) => driver.expireLease(jobId),
  })])
}

export function defineWorkflowFencing(label: string, driver: WorkflowStoreDriver): void {
  runFencingContractTests(label, [workflowFencingSubject({
    get store() { return driver.store },
    reset: () => driver.reset(),
    expireLease: (instanceId) => driver.setLeaseExpiry(instanceId, new Date(Date.now() - HOUR)),
  })])
}

/** `driver` is a getter: the schedule drivers of MySQL and D1 are created in `beforeAll`. */
export function defineScheduleFencing(label: string, driver: () => ScheduleDriver): void {
  runFencingContractTests(label, [scheduleFencingSubject({
    get store() { return driver().store },
    reset: () => clearRows(driver()),
    seed: (id) => insertRow(driver(), scheduleRow(id, { nextRunAt: Date.now() - 60_000 })),
    expireLease: (id) => updateRow(driver(), id, { leaseAt: Date.now() - HOUR }),
  })])
}

/** Inbox and outbox delivery share one driver and one contract run. */
export function defineDeliveryFencing(label: string, driver: DeliveryDriver): void {
  runFencingContractTests(label, [
    inboxFencingSubject({
      get inbox() { return driver.inbox },
      reset: () => driver.reset(),
      record: (slot) => inboxRecordFor(slot === "a" ? 0 : 1),
      keyOf: (record) => ({ consumerKey: record.consumerKey, messageId: record.messageId, scopeId: record.scopeId }),
      expire: () => driver.advance(HOUR),
    }),
    outboxFencingSubject({
      get outbox() { return driver.outbox },
      reset: () => driver.reset(),
      record: (slot) => outboxRecordFor(slot === "a" ? 0 : 1),
      keyOf: (record) => ({ messageId: record.envelope.messageId, scopeId: record.scopeId }),
      expire: () => driver.advance(HOUR),
    }),
  ])
}

export function defineLeaseFencing(label: string, driver: LeaseDriver): void {
  runFencingContractTests(label, [leaseFencingSubject({
    get leases() { return driver.store },
    reset: () => driver.reset(),
    resource: (slot) => CELLS[slot === "a" ? 0 : 1]!,
    expire: () => driver.advance(HOUR),
  })])
}
