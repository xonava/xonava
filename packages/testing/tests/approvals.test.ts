import { createInMemoryApprovalProvider } from "../src/in-memory-approvals"
import { runApprovalContractTests } from "../src/contracts/approvals"

for (const transactions of [true, false]) {
  runApprovalContractTests({
    label: transactions ? "the in-memory provider" : "the in-memory provider without transactions",
    interleaves: !transactions,
    setup: () => {
      let memory = createInMemoryApprovalProvider({ transactions })
      // The provider is replaced on reset, so everything goes through getters.
      return {
        persistence: new Proxy({}, { get: (_target, key) => (memory.persistence as never)[key] }) as never,
        auditSinkFactory: { create: (persistence) => memory.auditSinkFactory.create(persistence) },
        reset: async () => { memory = createInMemoryApprovalProvider({ transactions }) },
        audit: async () => memory.audit(),
      }
    },
  })
}
