#!/usr/bin/env node
// Fails unless a vitest JSON report says that tests ran and every one of them passed. A skipped
// test counts against it: the real-Docker files skip themselves when Docker doesn't answer, and
// vitest exits 0 then. Run by .github/workflows/docker-tests.yml.
import { readFileSync } from 'node:fs'

const { numTotalTests: total, numPassedTests: passed } = JSON.parse(readFileSync(process.argv[2], 'utf8'))
console.log(`${passed} of ${total} tests passed`)
if (!(total > 0 && passed === total)) {
  console.error('Every test in a real-Docker file has to run and pass here. A skipped one proves nothing.')
  process.exit(1)
}
