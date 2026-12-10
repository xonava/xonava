#!/usr/bin/env node
import { main } from "./main"

process.exit(await main(process as never))
