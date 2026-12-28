import { promises as fs } from 'node:fs'
import path from 'node:path'
import { recordExtractionError } from '../errors.js'
import { EdgeType, serviceId } from '@neat.is/types'
import type { InfraNode, ServiceNode } from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import { K8S_KIND_TO_INFRA_KIND, readK8sManifests, type K8sManifestFile } from '../k8s-manifests.js'
import { toPosix } from '../calls/shared.js'
import { emitPlatformResourceEdge, lineContaining, makeInfraNode } from './shared.js'
import { declared } from '../declare.js'

// The kinds that carry a pod template we read the declared image + replica count
// from. Service / Ingress / Job-style kinds have neither (a Job/CronJob nests its
// template a level deeper and is left for a later rung).
const WORKLOAD_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet'])

// The k8s deployment substrate — the DECLARED half. Reads workload manifests
// (multi-document YAML with a `kind`/`metadata.name`) and records the desired
// deploy state: the container image and replica count a Deployment/StatefulSet/
// DaemonSet declares. The declared state is stamped onto the `service:<name>` node
// the workload runs (`declaredImage`/`declaredReplicas`), where the k8s observed
// reader stamps the running image / ready replicas — the two provenances fuse on
// one node so the divergence detector can name a declared-vs-running deploy drift,
// including the stuck rollout that mints no incident (service still up on the old
// image). The workload also gets its own `infra:k8s-deployment:<name>` InfraNode
// with image/replicas + a RUNS_ON edge, for topology and blast-radius.
//
// The InfraNode is keyed NAME-ONLY (`infraId(kind, metadata.name)`), not
// `<ns>/<name>`: a manifest frequently omits `metadata.namespace` (relying on
// `kubectl apply -n`), so the name is the only key the declared manifest and the
// live cluster can both produce, and it matches NEAT's name-based identity (a
// ServiceNode is `service:<name>`, ADR-010). The namespace rides as an attribute.
export async function addK8sResources(
  graph: NeatGraph,
  scanPath: string,
  manifests?: readonly K8sManifestFile[],
): Promise<{ nodesAdded: number; edgesAdded: number }> {
  let nodesAdded = 0
  let edgesAdded = 0
  for (const { file, resources, error } of manifests ?? (await readK8sManifests(scanPath))) {
    if (error) recordExtractionError('infra k8s', path.relative(scanPath, file), error)
    const relFile = toPosix(path.relative(scanPath, file))
    // Read again only for the line of a declared image, which needs the text and not its parse.
    let text: string | undefined
    for (const resource of resources) {
      const { name, namespace } = resource
      const infraKind = K8S_KIND_TO_INFRA_KIND[resource.kind]!

      const isWorkload = WORKLOAD_KINDS.has(resource.kind)
      const image = isWorkload ? resource.image : undefined
      const replicas = isWorkload && typeof resource.replicas === 'number' ? resource.replicas : undefined

      const base = makeInfraNode(infraKind, name, 'kubernetes')
      const node: InfraNode = {
        ...base,
        ...(namespace ? { namespace } : {}),
        ...(image ? { image } : {}),
        ...(replicas !== undefined ? { replicas } : {}),
      }
      declared(graph, 'node', node.id)
      if (!graph.hasNode(node.id)) {
        graph.addNode(node.id, node)
        nodesAdded++
      }

      // Stamp the declared deploy state on the ServiceNode the workload runs — the
      // node the observed cluster reader stamps running-image/ready onto, so the two
      // fuse there. Only when the service already exists: no phantom, no dangle.
      if (isWorkload) {
        const svcId = serviceId(name)
        if (graph.hasNode(svcId)) {
          const svc = graph.getNodeAttributes(svcId) as ServiceNode
          graph.replaceNodeAttributes(svcId, {
            ...svc,
            platform: svc.platform ?? 'kubernetes',
            ...(image ? { declaredImage: image } : {}),
            ...(replicas !== undefined ? { declaredReplicas: replicas } : {}),
          })
          if (image) text ??= await fs.readFile(file, 'utf8').catch(() => '')
          // Topology edge — the service runs on this declared k8s workload. The
          // InfraNode already exists (enriched above), so this only adds the edge.
          edgesAdded += emitPlatformResourceEdge(
            graph,
            svcId,
            EdgeType.RUNS_ON,
            infraKind,
            name,
            'kubernetes',
            relFile,
            lineContaining(text ?? '', image),
          ).edgesAdded
        }
      }
    }
  }
  return { nodesAdded, edgesAdded }
}
