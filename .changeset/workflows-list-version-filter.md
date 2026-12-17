---
"@xonava/core": patch
"@xonava/adapters": patch
---

`xonava workflows list --version <n>` (the `workflows.list` action's `workflowVersion`, and `ListWorkflowsArgs.workflowVersion` on the PostgreSQL, MySQL and D1 workflow stores) lists only the instances pinned to that definition version. The value must be a positive integer; anything else is refused.
