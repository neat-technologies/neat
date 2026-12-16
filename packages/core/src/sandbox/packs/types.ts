import type { StubFixture } from '@neat.is/types'

// A vendor answer pack (sandbox-qa.md section 10, ADR-313 R3): stub fixtures in section 8's shape,
// with a name and a version, for a known vendor's API hosts. Every answer is NEAT's stand-in,
// shaped from the vendor's public API reference, never production data. The stub ranks a pack
// below the repo's own fixtures.

export interface VendorPack {
  /** Stable id, lower case: `google-sheets`. */
  name: string
  /** What a verdict calls the vendor: `Google Sheets`. */
  vendor: string
  /** Bumped whenever an answer changes, so a verdict names the answers it rested on. */
  version: number
  /**
   * The n8n node types this pack answers for, each measured against n8n-nodes-base 3.4.4 (the
   * pinned image's). A node type not listed is never covered by this pack, even on its hosts.
   */
  nodes: readonly string[]
  fixtures: readonly StubFixture[]
}

/** A pack's reference as a verdict and the stub log carry it: `google-sheets@1`. */
export function packRef(p: Pick<VendorPack, 'name' | 'version'>): string {
  return `${p.name}@${p.version}`
}

/** How a verdict names a pack: `NEAT's Google Sheets pack v1`. */
export function packLabel(p: Pick<VendorPack, 'vendor' | 'version'>): string {
  return `NEAT's ${p.vendor} pack v${p.version}`
}
