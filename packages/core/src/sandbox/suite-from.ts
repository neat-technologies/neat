/** Whether the run may take a relaxation from base's files (`NEAT_GATE_SUITE_FROM`, recon-worker.md rule 5): unset or `base`. */
export function gateSuiteFromBase(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NEAT_GATE_SUITE_FROM === undefined || env.NEAT_GATE_SUITE_FROM === 'base'
}
