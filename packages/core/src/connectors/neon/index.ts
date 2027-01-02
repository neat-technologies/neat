import type { ResolveConnectorTarget } from '../index.js'
import type { ConnectorContext, ObservedConnector, ObservedSignal } from '../types.js'
import { DEFAULT_NEON_STATEMENT_LIMIT, fetchNeonStatements } from './client.js'
import { diffNeonStatementsToSignals, type NeonStatementBaseline } from './map.js'
import { advanceStatementClock, splitStatementRead, statementReadNote, statementReadWarning, type StatementReadClock } from '../pg-stat-statements.js'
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
  private readonly clock: StatementReadClock = {}
  private warning: string | undefined
  private note: string | undefined

  constructor(
    private readonly config: NeonConnectorConfig,
    private readonly deps: NeonConnectorDeps = {},
  ) {}

  async poll(ctx: ConnectorContext): Promise<ObservedSignal[]> {
    const credentials = readNeonCredentials(ctx.credentials)
    const fetchStatements = this.deps.fetchStatements ?? fetchNeonStatements
    this.warning = undefined
    this.note = undefined
    const rows = await fetchStatements(
      credentials.connectionString,
      this.config.projectId,
      this.config.statementLimit ?? DEFAULT_NEON_STATEMENT_LIMIT,
    )
    const readCtx = advanceStatementClock(rows, this.clock)
    const { visible, hidden, ownLogin } = splitStatementRead(rows)
    this.warning = statementReadWarning({ visible: visible.length, hidden, ownLogin, first: readCtx.first, sinceKnown: readCtx.sinceKnown }, 'on Neon, GRANT pg_monitor TO the role')
    const signals = diffNeonStatementsToSignals(visible, this.baselines, (this.deps.now?.() ?? new Date()).toISOString(), readCtx)
    if (!this.warning) this.note = statementReadNote(signals.length, readCtx, visible.length)
    return signals
  }

  // #2637: why a read that counted nothing, with nothing wrong, counted nothing.
  pollNote(): string | undefined {
    return this.note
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
