import { describe, it, expect } from 'vitest'
import { StubFixtureSchema } from '@neat.is/types'
import { N8N_VENDOR_HOSTS } from '../src/extract/n8n/hosts.js'
import { describePacks, packLabel, packLabelOf, packRef, VENDOR_PACKS, type VendorPack } from '../src/sandbox/packs/index.js'
import { CLICKUP_PACK } from '../src/sandbox/packs/clickup.js'
import { GOOGLE_PACK } from '../src/sandbox/packs/google.js'
import { GOOGLE_SHEETS_PACK } from '../src/sandbox/packs/google-sheets.js'
import { SLACK_PACK } from '../src/sandbox/packs/slack.js'
import { STRIPE_PACK } from '../src/sandbox/packs/stripe.js'
import { TWILIO_PACK } from '../src/sandbox/packs/twilio.js'
import { stubAnswer, type PackFixture } from '../src/sandbox/stub-plan.js'
import { hasTiedFixtures } from '../src/sandbox/stubs.js'

// NEAT's vendor answer packs (sandbox-qa.md section 10, ADR-313 R3). The requests below are the
// ones n8n-nodes-base 3.4.4's own node code made when run against the stub, per operation
// (measured on the packs' PR): each must get a pack answer, in the shape the node reads.

const fixturesOf = (p: VendorPack): PackFixture[] => p.fixtures.map((f) => ({ ...f, pack: packRef(p) }))
const ALL = VENDOR_PACKS.flatMap(fixturesOf)
const answer = (host: string, method: string, path: string) => stubAnswer([], { host, method, path }, ALL)
type Body = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

describe('every pack', () => {
  it('is fixtures in section 8 shape, within the schema limits', () => {
    for (const p of VENDOR_PACKS) {
      expect(p.version).toBeGreaterThanOrEqual(1)
      expect(p.name).toMatch(/^[a-z][a-z0-9-]*$/)
      for (const f of p.fixtures) expect(StubFixtureSchema.safeParse(f).success, `${p.name} ${f.method} ${f.path}`).toBe(true)
    }
  })

  it('has a unique name, and no two fixtures across all packs tie for one request', () => {
    expect(new Set(VENDOR_PACKS.map((p) => p.name)).size).toBe(VENDOR_PACKS.length)
    expect(hasTiedFixtures(VENDOR_PACKS.flatMap((p) => p.fixtures))).toBe(false)
  })

  it("answers only hosts the vendor table gives the node types it names, so a pack never invents a host", () => {
    for (const p of VENDOR_PACKS) {
      const allowed = new Set(p.nodes.flatMap((t) => N8N_VENDOR_HOSTS[t] ?? []))
      expect(p.nodes.length).toBeGreaterThan(0)
      for (const f of p.fixtures) expect(allowed.has(f.host), `${p.name} answers ${f.host}`).toBe(true)
    }
  })

  it('holds no production-looking secret: tokens and ids are stand-ins', () => {
    const text = JSON.stringify(VENDOR_PACKS)
    expect(text).not.toMatch(/sk_live_|rk_live_|xox[bpa]-|ya29\./)
  })

  it('is named for a reader by vendor and version, never as the vendor itself', () => {
    expect(packRef(GOOGLE_SHEETS_PACK)).toBe('google-sheets@1')
    expect(packLabel(GOOGLE_SHEETS_PACK)).toBe("NEAT's Google Sheets pack v1")
    expect(packLabelOf('slack@1')).toBe("NEAT's Slack pack v1")
    expect(packLabelOf('gone@3')).toBe("NEAT's gone pack v3")
    expect(describePacks(['google-sheets@1', 'google@1', 'google-sheets@1'])).toBe("NEAT's Google Sheets pack v1 and NEAT's Google pack v1")
  })
})

describe('the Google pack', () => {
  it('answers the service-account JWT exchange and an OAuth2 refresh at the token endpoint', () => {
    const a = answer('oauth2.googleapis.com', 'POST', '/token')
    expect(a.pack).toBe('google@1')
    expect(a.body as Body).toMatchObject({ access_token: expect.any(String), token_type: 'Bearer', expires_in: expect.any(Number) })
  })

  it('answers the Drive files calls the Sheets node makes', () => {
    expect((answer('www.googleapis.com', 'GET', '/drive/v3/files').body as Body).files).toHaveLength(1)
    expect(answer('www.googleapis.com', 'DELETE', '/drive/v3/files/1AbCdEf')).toMatchObject({ status: 204, pack: 'google@1' })
  })

  it('covers no Gmail call: the node is not one it names', () => {
    expect(GOOGLE_PACK.nodes).not.toContain('n8n-nodes-base.gmail')
    expect(answer('www.googleapis.com', 'POST', '/gmail/v1/users/me/messages/send').pack).toBeUndefined()
  })
})

describe('the Google Sheets pack', () => {
  // Read rows and append a row, Google Sheets node 4.5 and 4.7.
  it('answers the spreadsheet lookup with Sheet1, id 0, the sheet a new spreadsheet starts with', () => {
    const a = answer('sheets.googleapis.com', 'GET', '/v4/spreadsheets/1AbCdEf')
    expect(a.pack).toBe('google-sheets@1')
    expect((a.body as Body).sheets[0].properties).toMatchObject({ sheetId: 0, title: 'Sheet1' })
  })

  it('answers a read with a header row and rows', () => {
    const a = answer('sheets.googleapis.com', 'GET', "/v4/spreadsheets/1AbCdEf/values/'Sheet1'")
    const values = (a.body as Body).values as string[][]
    expect(values.length).toBeGreaterThan(1)
    expect(values.every((r) => r.length === values[0]!.length)).toBe(true)
  })

  it('answers an append, the column batch update before it and the row write', () => {
    expect((answer('sheets.googleapis.com', 'POST', '/v4/spreadsheets/1AbCdEf/values/Sheet1!A:D:append').body as Body).updates).toMatchObject({ updatedRows: 1 })
    expect((answer('sheets.googleapis.com', 'POST', '/v4/spreadsheets/1AbCdEf:batchUpdate').body as Body).replies).toBeDefined()
    expect((answer('sheets.googleapis.com', 'PUT', '/v4/spreadsheets/1AbCdEf/values/Sheet1!4:4').body as Body).updatedRows).toBe(1)
    expect((answer('sheets.googleapis.com', 'POST', '/v4/spreadsheets/1AbCdEf/values:batchUpdate').body as Body).totalUpdatedRows).toBe(1)
  })
})

describe('the Slack pack', () => {
  it('answers ok: true, which the node checks, on every method', () => {
    for (const f of SLACK_PACK.fixtures) expect((f.body as Body).ok).toBe(true)
  })

  it('answers a post with the channel, ts and message the node returns', () => {
    const a = answer('slack.com', 'POST', '/api/chat.postMessage')
    expect(a.body as Body).toMatchObject({ channel: expect.any(String), ts: expect.any(String), message: { text: expect.any(String) } })
  })

  it('answers a user lookup with a user, where {} gave the node an empty item', () => {
    expect((answer('slack.com', 'GET', '/api/users.info').body as Body).user.id).toMatch(/^U/)
  })

  it('ends every paged read after one page', () => {
    for (const m of ['conversations.history', 'conversations.replies', 'conversations.list', 'users.list']) {
      expect((answer('slack.com', 'GET', `/api/${m}`).body as Body).response_metadata.next_cursor).toBe('')
    }
  })
})

describe('the Stripe pack', () => {
  it('answers a list with data and has_more false, which {} broke (data is not iterable)', () => {
    const b = answer('api.stripe.com', 'GET', '/v1/customers').body as Body
    expect(b).toMatchObject({ object: 'list', has_more: false })
    expect(b.data).toHaveLength(1)
  })

  it('answers create, read and charge calls with test-mode objects', () => {
    expect(answer('api.stripe.com', 'POST', '/v1/customers').body as Body).toMatchObject({ object: 'customer', livemode: false })
    expect(answer('api.stripe.com', 'GET', '/v1/customers/cus_X').body as Body).toMatchObject({ object: 'customer' })
    expect(answer('api.stripe.com', 'POST', '/v1/charges').body as Body).toMatchObject({ object: 'charge', status: 'succeeded' })
    expect(answer('api.stripe.com', 'GET', '/v1/balance').body as Body).toMatchObject({ object: 'balance' })
  })
})

describe('the Twilio pack', () => {
  it('answers a sent message and a made call, under any account SID, with 201', () => {
    const sms = answer('api.twilio.com', 'POST', '/2010-04-01/Accounts/ACplaceholder/Messages.json')
    expect(sms).toMatchObject({ status: 201, pack: 'twilio@1' })
    expect(sms.body as Body).toMatchObject({ sid: expect.stringMatching(/^SM/), status: 'queued' })
    expect(answer('api.twilio.com', 'POST', '/2010-04-01/Accounts/undefined/Calls.json').body as Body).toMatchObject({ sid: expect.stringMatching(/^CA/) })
  })
})

describe('the ClickUp pack', () => {
  it('answers task create, get and update with a task', () => {
    for (const [m, p] of [['POST', '/api/v2/list/901/task'], ['GET', '/api/v2/task/86abc'], ['PUT', '/api/v2/task/86abc']] as const) {
      expect(answer('api.clickup.com', m, p).body as Body).toMatchObject({ id: expect.any(String), name: expect.any(String) })
    }
  })

  it("answers Get Tasks with an empty page, since the node pages until one is empty", () => {
    expect((answer('api.clickup.com', 'GET', '/api/v2/list/901/task').body as Body).tasks).toEqual([])
  })

  it('answers comments and the workspace lookups', () => {
    expect((answer('api.clickup.com', 'GET', '/api/v2/task/86abc/comment').body as Body).comments).toHaveLength(1)
    expect((answer('api.clickup.com', 'GET', '/api/v2/team').body as Body).teams).toHaveLength(1)
    expect(answer('api.clickup.com', 'POST', '/api/v2/task/86abc/comment').pack).toBe('clickup@1')
  })
})

describe('the shipped set', () => {
  it('is the six packs, Google and Google Sheets apart', () => {
    expect(VENDOR_PACKS.map(packRef)).toEqual(['google@1', 'google-sheets@1', 'slack@1', 'stripe@1', 'twilio@1', 'clickup@1'])
    expect([GOOGLE_PACK, GOOGLE_SHEETS_PACK, SLACK_PACK, STRIPE_PACK, TWILIO_PACK, CLICKUP_PACK]).toEqual([...VENDOR_PACKS])
  })
})
