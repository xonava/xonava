/** A writer that stops its own process at a named step. Bundled and run by writers.test.ts. */
import { createEncryptedSecretsFile } from "../secretsFile"

const [path, keys, operation, step, name, secret] = process.argv.slice(2) as [string, string, string, string, string, string]

const file = createEncryptedSecretsFile({
  path,
  masterKeys: keys,
  onStep: (reached) => { if (reached === step) process.kill(process.pid, "SIGKILL") },
})
if (operation === "rekey") await file.rekey()
else await file.set(name, secret)
