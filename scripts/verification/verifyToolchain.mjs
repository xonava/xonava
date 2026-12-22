// `npm run verify:toolchain`: package.json declares one npm version and every workflow uses it (see toolchainPolicy.mjs).
import { execFileSync } from "node:child_process"
import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { ACTION_PATH, actionViolations, declarationViolations, declaredNpmVersion, runningNpmViolations, workflowViolations } from "./toolchainPolicy.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url))
const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
const violations = declarationViolations(packageJson)
violations.push(...actionViolations(await readFile(join(root, ACTION_PATH), "utf8")))
const workflowDirectory = join(root, ".github/workflows")
for (const file of (await readdir(workflowDirectory)).filter((name) => /\.ya?ml$/.test(name)).sort()) {
  violations.push(...workflowViolations(`.github/workflows/${file}`, await readFile(join(workflowDirectory, file), "utf8")))
}
// In CI the action has installed the declared npm; elsewhere the local npm may differ (the lockfile must still be written with the declared one).
if (process.env.CI === "true" && violations.length === 0) {
  violations.push(...runningNpmViolations(declaredNpmVersion(packageJson), execFileSync("npm", ["--version"], { encoding: "utf8" }).trim()))
}
if (violations.length > 0) {
  console.error(`Toolchain check failed:\n${violations.map((line) => `  - ${line}`).join("\n")}\nFix: declare npm once in package.json "packageManager" and use ./.github/actions/setup-toolchain in every job that runs npm or node.`)
  process.exit(1)
}
console.log(`Toolchain check passed: ${packageJson.packageManager} in package.json, ${ACTION_PATH}, and every workflow job.`)
