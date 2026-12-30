import type { ResolveConnectorTarget } from '../index.js'
import type { ConnectorContext, ObservedConnector, ObservedSignal } from '../types.js'
import { DEFAULT_NEON_STATEMENT_LIMIT, fetchNeonStatements } from './client.js'
import { diffNeonStatementsToSignals, type NeonStatementBaseline } from './map.js'
import { splitStatementRead, statementReadWarning } from '../pg-stat-statements.js'
import { createNeonResolveTarget } from './resolve.js'
import { readNeonCredentials, type NeonConnectorConfig } from './types.js'

export * from './client.js'
export * from './map.js'
export * from './resolve.js'
export * from './types.js'

export interface NeonConnectorDeps {
  fetchStatements?: typeof fetchNeonStatements
  now?: () => Date
}

export class NeonConnector implements ObservedConnector {
  readonly provider = 'neon'
  private readonly baselines = new Map<string, NeonStatementBaseline>()
  private warning: string | undefined

  constructor(
    private readonly config: NeonConnectorConfig,
    private readonly deps: NeonConnectorDeps = {},
  ) {}

  async poll(ctx: ConnectorContext): Promise<ObservedSignal[]> {
    const credentials = readNeonCredentials(ctx.credentials)
    const fetchStatements = this.deps.fetchStatements ?? fetchNeonStatements
    this.warning = undefined
    const rows = await fetchStatements(
      credentials.connectionString,
      this.config.projectId,
      this.config.statementLimit ?? DEFAULT_NEON_STATEMENT_LIMIT,
    )
    const first = this.baselines.size === 0
    const { visible, hidden, ownLogin } = splitStatementRead(rows)
    this.warning = statementReadWarning({ visible: visible.length, hidden, ownLogin, first }, 'on Neon, GRANT pg_monitor TO the role')
    return diffNeonStatementsToSignals(
      visible,
      this.baselines,
      (this.deps.now?.() ?? new Date()).toISOString(),
    )
  }

  // #2637: a poll that reads nothing it can count, or only a baseline, says so.
  pollWarning(): string | undefined {
    return this.warning
  }
}

export function createNeonConnector(
  config: NeonConnectorConfig,
  deps: NeonConnectorDeps = {},
): { connector: ObservedConnector; resolveTarget: ResolveConnectorTarget } {
  return {
    connector: new NeonConnector(config, deps),
    resolveTarget: createNeonResolveTarget(config),
  }
}
