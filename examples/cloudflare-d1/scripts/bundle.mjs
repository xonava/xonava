// Bundles the Worker into dist/worker.js (the single file `wrangler deploy` and Miniflare run) and the local runner into dist/dev.js.
import { build } from "esbuild"

// esbuild would apply the tsconfig.json found next to each source file. Installed packages ship none, but in this repository the
// linked packages/adapters has one that maps @xonava/core to its sources, which would bundle a second copy of core. An empty
// tsconfigRaw makes the bundle resolve exactly what an installed application resolves: the packages' public exports.
const tsconfigRaw = "{}"

await build({
  entryPoints: ["src/worker.ts"],
  outfile: "dist/worker.js",
  bundle: true,
  format: "esm",
  target: "es2022",
  platform: "browser",
  conditions: ["workerd", "worker", "browser"],
  tsconfigRaw,
  logLevel: "warning",
})

await build({
  entryPoints: ["src/dev.ts"],
  outfile: "dist/dev.js",
  bundle: true,
  packages: "external",
  format: "esm",
  platform: "node",
  target: "node22",
  tsconfigRaw,
  logLevel: "warning",
})
