---
"@xonava/core": patch
"@xonava/adapters": patch
"@xonava/testing": patch
---

The packages are no longer marked private. They are published privately to GitHub Packages (`https://npm.pkg.github.com`, scope `@xonava`) by the manual Publish workflow, under the proprietary `UNLICENSED` license, and never to npmjs.org. Each package's `prepublishOnly` guard refuses any other registry.
