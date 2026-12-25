---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Use one domain on its own. New import `@xonava/core/abac`: `createAccessControl` takes a catalog, plain policies and a plain user, and answers whether an action or a record is allowed, which rows a list may contain, whether a write is permitted, which fields may be shown, and why. It uses the evaluator the framework uses, and `@xonava/core/domain` keeps exporting the same objects. Every core domain now imports only the files it needs: `core/cache` loads 14 files instead of 59, `rate-limit` 6 instead of 56, `feature-flags` 16 instead of 58, `live` 26 instead of 88; a budget per import is checked by `verify:architecture`. Guides: "Use one domain on its own" and "Permissions on their own".

Fixed: `createAbacBundleCache`, when called without `at`, kept serving a bundle after the `startsAt` or `endsAt` of one of its policies had passed, so an expired policy could stay in force (and a new one stay out) until the policies changed or the entry was evicted.
