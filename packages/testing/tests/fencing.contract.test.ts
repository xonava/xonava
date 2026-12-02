import type { InboxPort, LeasePort, OutboxStore } from "@xonava/core/events"
import { ManualClock, MemoryWorkflowStore } from "../../core/src/__tests__/differential/workflowFixtures"
import { ModelDelivery, inboxRecordFor, outboxRecordFor } from "../integration/shared/deliveryStoreDifferentialModel"
import { CELLS, ModelLease } from "../integration/shared/leaseStoreDifferentialModel"
import { inboxFencingSubject, jobFencingSubject, leaseFencingSubject, outboxFencingSubject, runFencingContractTests, scheduleFencingSubject, workflowFencingSubject } from "../src/index"
import { createReservingMemoryJobStore } from "./memoryJobStores"
import { createMemoryMultiScheduleStore } from "./memorySchedules"

const HOURS = 2 * 3_600_000

const jobs = createReservingMemoryJobStore()
let jobClock = Date.now()
const workflowClock = new ManualClock()
const workflows = new MemoryWorkflowStore(workflowClock)
const schedules = createMemoryMultiScheduleStore()
let scheduleClock = Date.now()
let delivery = new ModelDelivery()
let leases = new ModelLease()

runFencingContractTests("in-memory", [
  jobFencingSubject({
    store: jobs, now: () => new Date(jobClock),
    reset: async () => { jobs.reset(); jobClock = Date.now() },
    expireLease: async () => { jobClock += HOURS; jobs.advance(HOURS) },
  }),
  workflowFencingSubject({
    store: workflows, now: () => workflowClock.now(),
    reset: async () => { workflows.rows.clear() },
    expireLease: async () => { workflowClock.current += HOURS },
  }),
  scheduleFencingSubject({
    store: schedules, now: () => new Date(scheduleClock),
    reset: async () => { schedules.reset(); scheduleClock = Date.now() },
    seed: async (id) => { schedules.seed(id) },
    expireLease: async () => { scheduleClock += HOURS },
  }),
  inboxFencingSubject({
    inbox: { observe: (record) => delivery.inbox.observe(record), claim: (key, owner, leaseMs) => delivery.inbox.claim(key, owner, leaseMs), renew: (key, fence, leaseMs) => delivery.inbox.renew(key, fence, leaseMs) } as InboxPort,
    reset: async () => { delivery = new ModelDelivery() },
    record: (slot) => inboxRecordFor(slot === "a" ? 0 : 1),
    keyOf: (record) => ({ consumerKey: record.consumerKey, messageId: record.messageId, scopeId: record.scopeId }),
    expire: async () => { await delivery.advance(HOURS) },
  }),
  outboxFencingSubject({
    outbox: { append: (record) => delivery.outbox.append(record), claim: (key, owner, leaseMs) => delivery.outbox.claim(key, owner, leaseMs), recordFailure: (key, fence, code, delayMs, maxAttempts) => delivery.outbox.recordFailure(key, fence, code, delayMs, maxAttempts) } as OutboxStore,
    reset: async () => { delivery = new ModelDelivery() },
    record: (slot) => outboxRecordFor(slot === "a" ? 0 : 1),
    keyOf: (record) => ({ messageId: record.envelope.messageId, scopeId: record.scopeId }),
    expire: async () => { await delivery.advance(HOURS) },
  }),
  leaseFencingSubject({
    leases: { acquire: (resource, owner, ms) => leases.store.acquire(resource, owner, ms), renew: (resource, fence, ms) => leases.store.renew(resource, fence, ms) } as LeasePort,
    reset: async () => { leases = new ModelLease() },
    resource: (slot) => CELLS[slot === "a" ? 0 : 1]!,
    expire: async () => { await leases.advance(HOURS) },
  }),
])

