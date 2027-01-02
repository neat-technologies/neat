// Whether tracking is in, service by service (sdk-install.md, What counts as
// wired). Each service's own installer answers for it.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { pickInstaller, type Wiring } from '../installers/index.js'

export type ServiceWiring = { service: string } & Wiring

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err))

async function wiringOf(dir: string): Promise<Wiring | undefined> {
  try {
    const installer = await pickInstaller(dir)
    return installer ? await installer.wiring(dir) : { wired: null, reason: 'no NEAT installer recognises its files' }
  } catch (err) {
    return { wired: null, reason: `its files can't be read: ${message(err)}` }
  }
}

/**
 * One answer per known service, in the order given, leaving out a service with
 * nothing to wire. With no known service, the scan root answers for itself.
 */
export async function listServiceWiring(
  scanPath: string,
  services: ReadonlyArray<{ name: string; dir: string }>,
): Promise<ServiceWiring[]> {
  const known = services.length > 0 ? services : [{ name: await rootName(scanPath), dir: '' }]
  const out: ServiceWiring[] = []
  const seen = new Set<string>()
  for (const s of known) {
    const dir = path.resolve(scanPath, s.dir)
    if (seen.has(dir)) continue
    seen.add(dir)
    const wiring = await wiringOf(dir)
    if (wiring) out.push({ service: s.name, ...wiring })
  }
  return out
}

async function rootName(scanPath: string): Promise<string> {
  try {
    const name = (JSON.parse(await fs.readFile(path.join(scanPath, 'package.json'), 'utf8')) as { name?: unknown }).name
    if (typeof name === 'string' && name.length > 0) return name
  } catch {
    // No readable package.json: the directory names it.
  }
  return path.basename(scanPath)
}
