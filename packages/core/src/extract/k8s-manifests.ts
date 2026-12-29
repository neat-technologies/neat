import { AsyncLocalStorage } from 'node:async_hooks'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { parseAllYamlDocuments, TextLimitError } from '../safe-parse.js'
import { CONFIG_FILE_EXTENSIONS, IGNORED_DIRS, isPythonVenvDir } from './shared.js'

/** Each Kubernetes kind NEAT reads from a manifest, and the infra kind it becomes. */
export const K8S_KIND_TO_INFRA_KIND: Record<string, string> = {
  Service: 'k8s-service',
  Deployment: 'k8s-deployment',
  StatefulSet: 'k8s-statefulset',
  DaemonSet: 'k8s-daemonset',
  CronJob: 'k8s-cronjob',
  Job: 'k8s-job',
  Ingress: 'k8s-ingress',
}

/** What the alias and infra phases use of one named document. */
export interface K8sResource {
  kind: string
  name: string
  namespace?: string
  selectorApp?: string
  labelApp?: string
  image?: string
  replicas?: unknown
}

export interface K8sManifestFile {
  file: string
  resources: K8sResource[]
  /** Why the text was not read, for the phase to record. */
  error?: TextLimitError
}

interface K8sDoc {
  kind?: string
  metadata?: { name?: string; namespace?: string; labels?: Record<string, string> }
  spec?: {
    selector?: { app?: string; matchLabels?: Record<string, string> }
    replicas?: unknown
    template?: { spec?: { containers?: Array<{ image?: string }> } }
  }
}

async function walkYamlFiles(start: string, depth = 0, max = 5): Promise<string[]> {
  if (depth > max) return []
  const out: string[] = []
  const entries = await fs.readdir(start, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue
      const child = path.join(start, entry.name)
      if (await isPythonVenvDir(child)) continue
      out.push(...(await walkYamlFiles(child, depth + 1, max)))
    } else if (entry.isFile() && CONFIG_FILE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(path.join(start, entry.name))
    }
  }
  return out
}

const passReads = new AsyncLocalStorage<Map<string, Promise<readonly K8sManifestFile[]>>>()

/** Run one extraction pass, in which the phases that read a scan root's manifests share one read of them. */
export function withSharedManifests<T>(pass: () => Promise<T>): Promise<T> {
  return passReads.run(new Map(), pass)
}

/** The Kubernetes manifests under `scanPath`, read once per pass. */
export function k8sManifests(scanPath: string): Promise<readonly K8sManifestFile[]> {
  const reads = passReads.getStore()
  const read = reads?.get(scanPath) ?? readK8sManifests(scanPath)
  reads?.set(scanPath, read)
  return read
}

/**
 * Parse every YAML file under `scanPath` and keep the few fields the alias and infra phases use
 * of its Kubernetes resources. Each parsed document is let go before the next file is read, so a
 * repository of large manifests never has them all in memory.
 */
export async function readK8sManifests(scanPath: string): Promise<K8sManifestFile[]> {
  const out: K8sManifestFile[] = []
  for (const file of await walkYamlFiles(scanPath)) {
    const content = await fs.readFile(file, 'utf8')
    try {
      // A pnpm lockfile holds no manifest, but a read of it here is the only report of one past a limit that no
      // service uses. It can be the repository's largest file, so its keys aren't each compared with every other.
      const uniqueKeys = path.basename(file) !== 'pnpm-lock.yaml'
      const docs = parseAllYamlDocuments(content, { uniqueKeys }).map((d) => d.toJSON() as K8sDoc | null)
      const resources = docs.flatMap((doc) => resourceOf(doc) ?? [])
      // Copied, because a short string cut from a text keeps the whole text in memory.
      if (resources.length > 0) out.push({ file, resources: structuredClone(resources) })
    } catch (err) {
      if (err instanceof TextLimitError) out.push({ file, resources: [], error: err })
    }
  }
  return out
}

function resourceOf(doc: K8sDoc | null): K8sResource | null {
  if (!doc?.kind || !doc.metadata?.name || !Object.hasOwn(K8S_KIND_TO_INFRA_KIND, doc.kind)) return null
  const { metadata, spec } = doc
  return {
    kind: doc.kind,
    name: metadata.name!,
    namespace: metadata.namespace,
    selectorApp: spec?.selector?.app ?? spec?.selector?.matchLabels?.app,
    labelApp: metadata.labels?.app,
    image: spec?.template?.spec?.containers?.[0]?.image,
    replicas: spec?.replicas,
  }
}
