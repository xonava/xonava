#!/usr/bin/env node
import { loadConfigModule } from "./loadConfig"
import { runCli } from "./run"

const controller = new AbortController()
let interrupts = 0
process.on("SIGINT", () => {
  interrupts += 1
  // First Ctrl-C cancels the running action cleanly; a second one gives up waiting for it.
  if (interrupts === 1) controller.abort()
  else process.exit(130)
})

const code = await runCli(process.argv.slice(2), {
  stdout: (text) => { process.stdout.write(text) },
  stderr: (text) => { process.stderr.write(text) },
  loadConfig: loadConfigModule,
  signal: controller.signal,
  env: process.env,
})
// Exit explicitly: the config's connections may keep the event loop alive after the action has finished.
process.exit(code)
