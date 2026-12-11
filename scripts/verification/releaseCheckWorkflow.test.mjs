/**
 * Regression test for .github/workflows/release-check.yml (run by `npm run test:verification`).
 *
 * The shares upload their evidence under FRAMEWORK_CONFORMANCE_RUN_ID and the summary reads it back under the same ID.
 * A re-run of failed jobs is a new run attempt, so a run ID that includes run_attempt would make the summary look for
 * evidence in a directory the passed shares never wrote to. This test reads the workflow text and fails if that returns.
 */
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"

const workflowPath = resolve(dirname(fileURLToPath(import.meta.url)), "../../.github/workflows/release-check.yml")

describe("release-check workflow run ID", () => {
  it("does not include run_attempt, so re-runs of failed jobs find the evidence of passed shares", async () => {
    const text = await readFile(workflowPath, "utf8")
    const definitions = text.split("\n").filter(line => /^\s*FRAMEWORK_CONFORMANCE_RUN_ID:/.test(line))
    assert.equal(definitions.length, 1, "FRAMEWORK_CONFORMANCE_RUN_ID must be defined exactly once, in the workflow env")
    assert.equal(definitions[0].trim(), "FRAMEWORK_CONFORMANCE_RUN_ID: release-${{ github.run_id }}")
    assert.doesNotMatch(text, /github\.run_attempt/, "the workflow must not read github.run_attempt: attempt-specific IDs break re-runs")
  })

  it("passes the same run ID to every share and to the summary through the workflow env", async () => {
    const text = await readFile(workflowPath, "utf8")
    const uploads = text.match(/\.release-check\/\$\{\{ env\.FRAMEWORK_CONFORMANCE_RUN_ID \}\}/g) ?? []
    assert.equal(uploads.length, 3, "each of the d1, pg and mysql shares must upload its evidence under the shared run ID")
    assert.match(text, /RELEASE_CHECK_SUMMARIZE_ONLY: release-evidence/, "the summary must run in summarize-only mode")
  })
})
