import { describe, it, expect } from 'vitest'
import { withMovedPortNote } from '../src/format.js'

// mcp-tools.md, "A local daemon off the default ports says so" (#1975). With
// another process on 8080/4318 the daemon came up on 8081/4319, and the footer
// gave no sign of the move.
const local = (port: number) =>
  `project=shop (prj_1) · binding=local · daemon=http://127.0.0.1:${port}`

describe('withMovedPortNote (#1975)', () => {
  it('names the port when a local daemon is off the default pair', () => {
    expect(withMovedPortNote(local(8081), 'http://127.0.0.1:8081')).toBe(
      `${local(8081)} · daemon moved off 8080/4318 (port 8081)`,
    )
  })

  it('leaves the line alone on the default pair', () => {
    expect(withMovedPortNote(local(8080), 'http://127.0.0.1:8080')).toBe(local(8080))
  })

  it('leaves hosted and pinned endpoints alone', () => {
    const hosted = 'project=shop (prj_1) · binding=hosted@acme · daemon=https://api.neat.is/x'
    expect(withMovedPortNote(hosted, 'https://api.neat.is/x')).toBe(hosted)
    const pinned = 'project=pinned · binding=pinned · daemon=http://localhost:9000'
    expect(withMovedPortNote(pinned, 'http://localhost:9000')).toBe(pinned)
  })
})
