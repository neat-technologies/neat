// Per-occurrence ids for incidents that stand for a state (connectors.md §10): an App Store version's rejection, a
// halted Play release. The provider gives the state no change time, so its id alone can't tell a second rejection
// from the first, and the ledger keeps the first event per id. While a state stands, its id carries the time this
// run of it was first seen (`<id>@<first seen>`); once it clears that is forgotten, so a return is a new occurrence
// with its own id, which history, the card and root cause all show.

import type { ObservedSignal } from './types.js'

export class StateOccurrences {
  private readonly started = new Map<string, string>()

  constructor(private readonly prefix: string) {}

  /** Give each standing state's incident its occurrence id and time; forget the states no longer seen. */
  stamp(signals: ObservedSignal[], nowIso: string): void {
    const standing = new Set<string>()
    for (const s of signals) {
      const incident = s.incident
      if (!incident || !incident.id.startsWith(this.prefix)) continue
      standing.add(incident.id)
      const since = this.started.get(incident.id) ?? nowIso
      this.started.set(incident.id, since)
      incident.id = `${incident.id}@${since}`
      incident.timestamp = since
      s.lastObservedIso = since
    }
    for (const id of [...this.started.keys()]) if (!standing.has(id)) this.started.delete(id)
  }
}
