import { setTimeout as sleep } from 'node:timers/promises'
import { workOne } from '@parcels/queue'
import { handlers } from './handlers'

const IDLE_MS = 200

for (;;) {
  try {
    if (await workOne(handlers)) continue
  } catch (error) {
    console.error('worker: a job failed and will be tried again', error instanceof Error ? error.message : error)
    await sleep(2000)
  }
  await sleep(IDLE_MS)
}
