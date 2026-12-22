// One npm version for local work, CI, the release check and publish.
//
// The version is declared once, in package.json `packageManager` ("npm@x.y.z"). The local action .github/actions/setup-toolchain
// installs it; every workflow job that runs npm or node uses that action. The first 0.9.0 publish failed because publish.yml
// installed npm 11 while CI used the npm 10 that ships with Node 22, which accepted a lockfile npm 11 refuses. Nothing here
// weakens provenance or trusted publishing: publish.yml keeps its permissions and `npm publish --provenance` untouched.

export const TOOLCHAIN_ACTION = "./.github/actions/setup-toolchain"
export const ACTION_PATH = ".github/actions/setup-toolchain/action.yml"
// Trusted publishing (OIDC) needs npm 11.5.1 or newer.
export const MINIMUM_NPM = [11, 5, 1]

/** @returns {string[]} violations of the declaration in package.json */
export function declarationViolations(packageJson) {
  const declared = packageJson?.packageManager
  if (typeof declared !== "string" || !/^npm@\d+\.\d+\.\d+$/.test(declared)) {
    return [`package.json packageManager must be exactly "npm@<major>.<minor>.<patch>" (found ${JSON.stringify(declared)})`]
  }
  const parts = declared.slice(4).split(".").map(Number)
  for (let index = 0; index < 3; index += 1) {
    if (parts[index] > MINIMUM_NPM[index]) return []
    if (parts[index] < MINIMUM_NPM[index]) return [`${declared} is older than npm ${MINIMUM_NPM.join(".")}, which trusted publishing needs`]
  }
  return []
}

/** The npm version declared in package.json (the caller has checked it with declarationViolations). */
export const declaredNpmVersion = (packageJson) => String(packageJson.packageManager).slice(4)

/** @returns {string[]} violations of the shared action: it reads the declared version and names none itself */
export function actionViolations(actionText) {
  const violations = []
  if (/npm@\d/.test(actionText.replace(/\$\{version\}/g, ""))) violations.push(`${ACTION_PATH} names an npm version; it must read package.json packageManager`)
  if (!/packageManager/.test(actionText)) violations.push(`${ACTION_PATH} does not read package.json packageManager`)
  if (!/npm install -g "npm@\$\{version\}"/.test(actionText)) violations.push(`${ACTION_PATH} does not install the declared npm`)
  if (!/npm --version\)" = "\$\{version\}"/.test(actionText)) violations.push(`${ACTION_PATH} does not check the installed npm against the declared one`)
  return violations
}

/** Splits a workflow into its jobs by indentation (a job is a two-space key under `jobs:`). */
function jobsOf(text) {
  const lines = text.split("\n")
  const start = lines.findIndex((line) => /^jobs:\s*$/.test(line))
  if (start === -1) return []
  const jobs = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const match = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(lines[index])
    if (match) jobs.push({ name: match[1], lines: [] })
    else if (jobs.length > 0 && !/^\S/.test(lines[index])) jobs.at(-1).lines.push(lines[index])
    else if (/^\S/.test(lines[index]) && lines[index].trim() !== "") break
  }
  return jobs
}

/** @returns {string[]} violations in one workflow file */
export function workflowViolations(file, text) {
  const violations = []
  const code = text.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n")
  if (/actions\/setup-node@/.test(code)) violations.push(`${file}: uses actions/setup-node directly; use ${TOOLCHAIN_ACTION} so the npm version comes from package.json`)
  if (/\bnpm@\d/.test(code) || /npm (install|i) (-g|--global)\b/.test(code)) violations.push(`${file}: installs or names an npm version itself; the version is declared once, in package.json packageManager`)
  for (const job of jobsOf(text)) {
    const body = job.lines.filter((line) => !/^\s*#/.test(line))
    const usesNpm = (line) => /\b(npm|npx|node) /.test(line) && !/^\s*(- )?(name|uses):/.test(line)
    const runs = body.some(usesNpm)
    const setup = body.findIndex((line) => line.includes(`uses: ${TOOLCHAIN_ACTION}`))
    if (runs && setup === -1) violations.push(`${file}: job "${job.name}" runs npm or node without ${TOOLCHAIN_ACTION}`)
    if (setup !== -1) {
      const firstUse = body.findIndex(usesNpm)
      if (firstUse !== -1 && firstUse < setup) violations.push(`${file}: job "${job.name}" runs npm or node before ${TOOLCHAIN_ACTION}`)
    }
  }
  return violations
}

/** In CI, the running npm must be the declared one (the action installs it; this catches a skipped or failed step). */
export function runningNpmViolations(declared, running) {
  return declared === running ? [] : [`npm ${running} is running but package.json declares npm ${declared}`]
}
