import path from 'node:path'
import { promises as fs } from 'node:fs'
import type { ServiceNode } from '@neat.is/types'
import { NodeType } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { recordExtractionError } from './errors.js'
import { readK8sManifests, type K8sManifestFile, type K8sResource } from './k8s-manifests.js'
import {
  exists,
  findComposeFile,
  readComposeServices,
  type ComposeService,
  type DiscoveredService,
} from './shared.js'

// Populate ServiceNode.aliases from sources that the OTel layer is likely to
// see in span attributes:
//
//   - docker-compose service names (compose-DNS).
//   - Dockerfile LABEL values that name the service.
//   - k8s metadata.name (and the cluster-DNS variants) for Service /
//     Deployment / StatefulSet whose name matches a known service.
//
// resolveServiceId in ingest.ts checks aliases before falling back to a
// FRONTIER placeholder; promoteFrontierNodes uses them to retire stale
// placeholders once they map to a real service.

const K8S_KINDS_WITH_HOSTNAMES = new Set([
  'Service',
  'Deployment',
  'StatefulSet',
  'DaemonSet',
])

function addAliases(graph: NeatGraph, serviceId: string, candidates: Iterable<string>): void {
  if (!graph.hasNode(serviceId)) return
  const node = graph.getNodeAttributes(serviceId) as ServiceNode & { type?: string }
  if (node.type !== NodeType.ServiceNode) return
  const set = new Set(node.aliases ?? [])
  for (const c of candidates) {
    if (!c) continue
    if (c === node.name) continue
    set.add(c)
  }
  if (set.size === 0) return
  const updated: ServiceNode = { ...node, aliases: [...set].sort() }
  graph.replaceNodeAttributes(serviceId, updated)
}

function indexServicesByName(services: DiscoveredService[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const s of services) {
    map.set(s.node.name, s.node.id)
    map.set(path.basename(s.dir), s.node.id)
  }
  return map
}

async function collectComposeAliases(
  graph: NeatGraph,
  scanPath: string,
  serviceIndex: Map<string, string>,
): Promise<void> {
  const composePath = await findComposeFile(scanPath)
  if (!composePath) return

  let services: Record<string, ComposeService> | null
  try {
    services = await readComposeServices(composePath)
  } catch (err) {
    recordExtractionError(
      'aliases compose',
      path.relative(scanPath, composePath),
      err,
    )
    return
  }
  if (!services) return

  for (const [composeName, svc] of Object.entries(services)) {
    const serviceId = serviceIndex.get(composeName)
    if (!serviceId) continue
    const aliases = new Set<string>([composeName])
    if (svc.container_name) aliases.add(svc.container_name)
    if (svc.hostname) aliases.add(svc.hostname)
    addAliases(graph, serviceId, aliases)
  }
}

const LABEL_KEYS = new Set([
  'service',
  'service.name',
  'app',
  'app.name',
  'com.docker.compose.service',
  'org.opencontainers.image.title',
])

function parseDockerfileLabels(content: string): string[] {
  const out: string[] = []
  // Support `LABEL key=value`, `LABEL key="value with spaces"`, and the
  // multi-pair form `LABEL k1=v1 k2=v2`. We don't try to honour line
  // continuations — the common single-line form is enough.
  const lineRegex = /^\s*label\s+(.+)$/i
  for (const raw of content.split('\n')) {
    const m = lineRegex.exec(raw)
    if (!m) continue
    const rest = m[1]!
    const pairRegex = /([\w.-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s]+))/g
    let pair: RegExpExecArray | null
    while ((pair = pairRegex.exec(rest)) !== null) {
      const key = pair[1]!.toLowerCase()
      if (!LABEL_KEYS.has(key)) continue
      const value = pair[3] ?? pair[4] ?? pair[5] ?? ''
      if (value) out.push(value)
    }
  }
  return out
}

async function collectDockerfileAliases(
  graph: NeatGraph,
  services: DiscoveredService[],
): Promise<void> {
  for (const service of services) {
    const dockerfilePath = path.join(service.dir, 'Dockerfile')
    if (!(await exists(dockerfilePath))) continue
    let content: string
    try {
      content = await fs.readFile(dockerfilePath, 'utf8')
    } catch (err) {
      recordExtractionError('aliases dockerfile', dockerfilePath, err)
      continue
    }
    const aliases = parseDockerfileLabels(content)
    if (aliases.length > 0) addAliases(graph, service.node.id, aliases)
  }
}

function k8sHostnames(name: string, namespace: string | undefined): string[] {
  const ns = namespace ?? 'default'
  return [
    name,
    `${name}.${ns}`,
    `${name}.${ns}.svc`,
    `${name}.${ns}.svc.cluster.local`,
  ]
}

function k8sServiceTarget(
  resource: K8sResource,
  byName: Map<string, string>,
): string | null {
  // For `Service` resources, the target is whatever app the spec selects, not
  // necessarily the Service's own metadata.name. We prefer that mapping; if no
  // selector, fall back to the metadata.name match.
  for (const app of [resource.selectorApp, resource.labelApp, resource.name]) {
    if (app && byName.has(app)) return byName.get(app)!
  }
  return null
}

function collectK8sAliases(
  graph: NeatGraph,
  scanPath: string,
  serviceIndex: Map<string, string>,
  manifests: readonly K8sManifestFile[],
): void {
  for (const { file, resources, error } of manifests) {
    if (error) recordExtractionError('aliases k8s', path.relative(scanPath, file), error)
    for (const resource of resources) {
      if (!K8S_KINDS_WITH_HOSTNAMES.has(resource.kind)) continue
      const target = k8sServiceTarget(resource, serviceIndex)
      if (!target) continue
      addAliases(graph, target, k8sHostnames(resource.name, resource.namespace))
    }
  }
}

/** `manifests` is `readK8sManifests` of the same scan root, for a caller that shares it with the infra phase. */
export async function addServiceAliases(
  graph: NeatGraph,
  scanPath: string,
  services: DiscoveredService[],
  manifests?: readonly K8sManifestFile[],
): Promise<void> {
  const byName = indexServicesByName(services)
  await collectComposeAliases(graph, scanPath, byName)
  await collectDockerfileAliases(graph, services)
  collectK8sAliases(graph, scanPath, byName, manifests ?? (await readK8sManifests(scanPath)))
}
