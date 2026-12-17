import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { defineConfig, mergeConfig } from "vitest/config";
import base from "./vitest.config";

/**
 * Runs every test that imports Hono against Hono 4 (the `hono-v4` alias of the lowest supported major, kept in
 * devDependencies). The default configuration runs them against Hono 5. The peer range covers both majors.
 */
let honoV4Root = dirname(createRequire(import.meta.url).resolve("hono-v4"));
while (!honoV4Root.endsWith("hono-v4")) honoV4Root = dirname(honoV4Root);
const honoV4Version: string = JSON.parse(
  readFileSync(join(honoV4Root, "package.json"), "utf8"),
).version;
if (!honoV4Version.startsWith("4.")) {
  throw new Error(
    `The hono-v4 alias resolved Hono ${honoV4Version}, not Hono 4, so this run would not cover the lowest supported major. Fix: keep "hono-v4": "npm:hono@^4" in packages/adapters devDependencies and run npm install.`,
  );
}

export default mergeConfig(
  base,
  defineConfig({
    resolve: { alias: [{ find: /^hono(\/.*)?$/, replacement: "hono-v4$1" }] },
  }),
);
