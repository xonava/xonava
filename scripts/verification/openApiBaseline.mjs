// Pure helpers for verifyOpenApiBaseline.mjs: compare a generated OpenAPI document with the committed baseline.
//
// The baseline is the API contract as last reviewed. Any difference from it fails the check, so a change to the contract is
// always a change to the baseline file in the same pull request, where the diff is visible in review. The failure message says
// which differences are breaking and which are additive; the check never decides that a breaking change is acceptable. A
// breaking change is declared by updating the baseline.

/**
 * @param {string} baselineText the committed baseline file
 * @param {object} current the freshly generated document
 * @param {{ diffOpenApiDocuments: Function, formatOpenApiDiff: Function }} library `@xonava/adapters/openapi`
 * @returns {{ ok: boolean, breaking: number, additive: number, report: string }}
 */
export function compareWithBaseline(baselineText, current, library) {
  const currentText = serializeDocument(current)
  if (baselineText === currentText) return { ok: true, breaking: 0, additive: 0, report: "" }
  let baseline
  try { baseline = JSON.parse(baselineText) }
  catch { return { ok: false, breaking: 0, additive: 0, report: "The OpenAPI baseline is not valid JSON." } }
  const diff = library.diffOpenApiDocuments(baseline, current)
  const lines = []
  if (diff.breaking.length > 0) lines.push(`${diff.breaking.length} breaking change(s) against the committed baseline. A breaking change is declared by updating the baseline in the same pull request.`)
  else if (diff.additive.length > 0) lines.push(`${diff.additive.length} additive change(s) are not in the committed baseline.`)
  else lines.push("The generated document differs from the committed baseline only in metadata (descriptions, examples or ordering).")
  if (diff.changes.length > 0) lines.push(library.formatOpenApiDiff(diff))
  lines.push("If the change is intended, run `node scripts/verification/verifyOpenApiBaseline.mjs --update-baseline` and commit the new baseline.")
  return { ok: false, breaking: diff.breaking.length, additive: diff.additive.length, report: lines.join("\n") }
}

/** The exact text the baseline file holds, so equal documents give equal bytes. */
export function serializeDocument(document) {
  return `${JSON.stringify(document, null, 2)}\n`
}
