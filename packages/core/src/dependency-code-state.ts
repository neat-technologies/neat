// Which projects' dependency-code loop has started and not yet finished a pass
// (#2327). The loop (a producer) writes it; the graph-size breakdown (a query)
// reads it, so a size report can say dependency code is still being read.

const reading = new Set<string>()

export function markDependencyCodeReading(project: string, on: boolean): void {
  if (on) reading.add(project)
  else reading.delete(project)
}

/** True while the project's dependency-code loop has started and not yet finished a pass. */
export function dependencyCodeReading(project: string): boolean {
  return reading.has(project)
}
