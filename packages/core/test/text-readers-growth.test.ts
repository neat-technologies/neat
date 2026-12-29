import { describe, expect, it } from 'vitest'
import { DbErrorMessages, redactDbErrorText } from '@neat.is/types/redact'
import { redactEmails, redactPhoneNumbers, redactSecretValues, relativizeHomePaths } from '../src/credential-scrub.js'
import { capProcessLog, maskCredentialUrls, redactText } from '../src/connectors/kubernetes/process-context.js'
import { columnsFromSqlStatement, tableFromSqlStatement } from '../src/identity/sql-table.js'
import { templateProducesPath } from '../src/identity/route.js'
import { fillPathTemplate } from '../src/sandbox/routes-provider.js'
import { deepestApplicationFrame } from '../src/stacktrace.js'

// Each reader's time stays in line with the length of its text. Each one is given
// generated text of growing length and a generous allowance per character. A seeded
// generator, so a failure repeats.

const PIECES = [
  'a', 'A', '1', '_', '-', '.', ' ', '/', ':', '@', '=', '(', ')', '[', ']', '"', "'", '`', '\\', ',', ';', '&', '?', '%', '+', '$', '#', '<', '>', '\n', '\t', '\r', '\u2028',
  '://', 'http://', 'TOKEN', 'SECRET', 'API_KEY', 'password', 'token', 'secret', 'credentials', 'Bearer ', 'with password ', 'process.env.', 'os.getenv("',
  'eyJabcdefgh', 'sk-', 'glpat-', 'xoxb-', 'ghp_', 'hf_', 'SG.', 'ya29.', 'GOCSPX-', 'xapp-1-', 'xapp-1-A0-1-', 'hooks.slack.com/services/', '-----BEGIN PRIVATE KEY-----', '-----END PRIVATE KEY-----', '/home/', '/Users/', '/root', '%2F', 'C:',
  'at ', 'File "', '", line 1', ':1:2', ':1', '.ts', 'ext', '--user ', '--token ', 'authorization: ',
  'select ', ' from ', ' where ', 'insert into t (', 'update t set ', ' is ', '$is', '\n  ',
]
const LENGTHS = [2_000, 8_000, 32_000, 128_000]
const allowanceMs = (length: number): number => 60 + length / 400

function* texts(seed: number, count: number): Generator<(length: number) => string> {
  const rnd = (): number => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
  const some = (most: number): string => Array.from({ length: 1 + Math.floor(rnd() * most) }, () => PIECES[Math.floor(rnd() * PIECES.length)]).join('')
  const of = (start: string, body: string, end: string) => (length: number): string => start + body.repeat(Math.ceil(length / body.length)) + end
  for (const piece of PIECES) yield of('', piece, '')
  for (let i = 0; i < count; i++) yield of(rnd() < 0.5 ? some(2) : '', some(3), rnd() < 0.5 ? some(1) : '')
}

/** The least of a few readings, stopping at the first inside the allowance. */
function timeOf(read: () => unknown, allowance: number): number {
  let least = Infinity
  for (let i = 0; i < 3 && least > allowance; i++) {
    const started = performance.now()
    read()
    least = Math.min(least, performance.now() - started)
  }
  return least
}

const event = (message: string) => ({ name: 'exception', attributes: { 'exception.type': 'X', 'exception.message': message } })

const READERS: Array<[string, (text: string) => unknown]> = [
  ['credential values', redactSecretValues],
  ['email addresses', redactEmails],
  ['home paths', relativizeHomePaths],
  ['phone numbers', redactPhoneNumbers],
  ['a process log', redactText],
  ['the end of a process log', (text) => capProcessLog(`${text}.`)],
  ['credential URLs', maskCredentialUrls],
  ['a stack trace', (text) => deepestApplicationFrame(text)],
  [
    'a SQL statement',
    (text) => {
      for (const statement of [text, `select a from t where ${text}`, `update t set ${text}`]) {
        tableFromSqlStatement(statement)
        columnsFromSqlStatement(statement)
      }
    },
  ],
  [
    'a remembered database error',
    (text) => {
      const quarter = text.slice(0, text.length / 4)
      const memory = new DbErrorMessages()
      memory.remember('trace', [`${quarter}!${quarter}`])
      return redactDbErrorText({ client: false, attributes: {}, events: [event(text)], status: { code: 1, message: text } }, memory.known('trace'))
    },
  ],
  [
    'many database errors and one status',
    (text) => {
      const errors = text.slice(0, text.length / 2).match(/[\s\S]{1,60}/g) ?? []
      const events = errors.map((message, i) => ({ ...event(`${message} ${i}`), attributes: { ...event(`${message} ${i}`).attributes, 'exception.type': 'PrismaClientKnownRequestError' } }))
      return redactDbErrorText({ client: false, attributes: {}, events, status: { code: 0, message: text } })
    },
  ],
  ['the parameters of a route', fillPathTemplate],
  ['a route and its path', (text) => templateProducesPath(`/${text.slice(0, text.length / 2)}`, `/${text}`)],
]

describe('the time a reader takes stays in line with the length of the text', () => {
  it.each(READERS)('%s', (_name, read) => {
    for (const text of texts(1, 400)) {
      for (const length of LENGTHS) {
        const input = text(length)
        const allowance = allowanceMs(input.length)
        const took = timeOf(() => read(input), allowance)
        // The text isn't printed: the seed finds it again.
        if (took > allowance) expect.fail(`${input.length} characters took ${Math.round(took)} ms, past the ${Math.round(allowance)} ms allowed`)
      }
    }
  }, 120_000)
})

describe('the time to match a route template stays in line with its segments', () => {
  const SEGMENTS = ['a', 'b', ':p', ':o?', '*', ':r*']

  it.each([24, 200, 2_000, 16_000])('%i segments', (count) => {
    for (const first of SEGMENTS) {
      for (const second of SEGMENTS) {
        for (const third of ['a', '*']) {
          const template = `/${Array.from({ length: count / 2 }, (_, i) => [first, second, third][i % 3]).join('/')}/z`
          for (const path of ['/a'.repeat(count), '/a/b'.repeat(count / 2)]) {
            const allowance = 60 + count / 100
            const took = timeOf(() => templateProducesPath(template, path), allowance)
            if (took > allowance) expect.fail(`${count} segments took ${Math.round(took)} ms, past the ${Math.round(allowance)} ms allowed`)
          }
        }
      }
    }
  }, 60_000)

  it('a route and a path of more segments than any real one has', () => {
    const template = '/:a?'.repeat(250_000)
    const path = '/a'.repeat(500_000)
    let answer: boolean | undefined
    expect(timeOf(() => (answer = templateProducesPath(template, path)), 1_500)).toBeLessThan(1_500)
    expect(answer).toBeUndefined()
  })
})
