---
"@xonava/core": patch
---

Mandatory mutation authority. New `createUnrestrictedMutationPlan({ identity, scope, writableFields })` in `@xonava/core/security` issues an unforgeable, frozen plan for deliberately unconstrained mutations: it enforces only the `writableFields` allow-list and the usual identity and scope match. New opt-in `requireMutationPlan` option on `createOperationContext` makes an allowed mutation without any authorization plan fail closed with `ForbiddenError`, in both the standard and atomic-batch pipelines. Default behaviour is unchanged.
