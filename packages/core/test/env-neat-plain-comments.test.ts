import { describe, expect, it } from 'vitest'
import { renderEnvNeat } from '../src/installers/templates.js'

// .env.neat is read by the user, not by NEAT's maintainers, so its comments carry no
// ADR or issue numbers (#2271 finding 14).
describe('.env.neat comments', () => {
  for (const [label, text] of [
    ['attachment', renderEnvNeat('api', 'app', '--require @neat.is/otel-node/register', ['@prisma/instrumentation#PrismaInstrumentation'])],
    ['advisory', renderEnvNeat('api', 'app')],
  ] as const) {
    it(`cites no ADR or issue number (${label})`, () => {
      const comments = text.split('\n').filter((l) => l.startsWith('#'))
      expect(comments.length).toBeGreaterThan(0)
      for (const line of comments) {
        expect(line).not.toMatch(/ADR-\d+/)
        expect(line).not.toMatch(/#\d+/)
      }
    })
  }
})
