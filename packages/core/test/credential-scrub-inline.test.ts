import { describe, expect, it } from 'vitest'
import { redactSecretValues } from '../src/credential-scrub.js'
import { clipEvidence } from '../src/extract/calls/shared.js'

// Credentials written inline in source or error text (#1769): an evidence
// snippet is a source line, so the scrub has to read the ways JS, TS and Python
// usually spell a credential, not only JSON fields and upper-case env lines.

describe('redactSecretValues: inline credentials', () => {
  const cases: Array<[string, string, string]> = [
    ['unquoted object key', 'new Client({ host: "db", user: "admin", password: "examplePassw0rd" })', 'new Client({ host: "db", user: "admin", password: "[REDACTED]" })'],
    ['camelCase key, single quotes', "axios.post(url, { apiKey: 'exampleKeyValue123' })", "axios.post(url, { apiKey: '[REDACTED]' })"],
    ['backtick value', 'const opts = { secret: `exampleSecret42` }', 'const opts = { secret: `[REDACTED]` }'],
    ['quoted key', "{ 'client_secret': 'cs-example-1' }", "{ 'client_secret': '[REDACTED]' }"],
    ['camelCase const', 'const apiKey = "zq8Lm2Xv9Kp4Rt7Wy1Bn6Cd3Fg5Hj0Qs"', 'const apiKey = "[REDACTED]"'],
    ['lower-case assignment', 'let password = "hunter2hunter2"', 'let password = "[REDACTED]"'],
    ['prefixed name', 'this.dbPassword = "examplePw1"', 'this.dbPassword = "[REDACTED]"'],
    ['python assignment', 'api_key = "example-python-key"', 'api_key = "[REDACTED]"'],
    ['python secret key', "SECRET_KEY = 'django-insecure-example'", "SECRET_KEY = '[REDACTED]'"],
    ['access key', 'const secretAccessKey = "exampleAccessKey99"', 'const secretAccessKey = "[REDACTED]"'],
    ['auth token', 'authToken: "example-auth-token"', 'authToken: "[REDACTED]"'],
    ['env fallback ||', 'const s = process.env.SECRET || "fallbackS3cretValue99"', 'const s = process.env.SECRET || "[REDACTED]"'],
    ['env fallback ??', "process.env['API_KEY'] ?? 'exampleFallbackKey'", "process.env['API_KEY'] ?? '[REDACTED]'"],
    ['python environ.get', 'os.environ.get("DB_PASSWORD", "examplePw2")', 'os.environ.get("DB_PASSWORD", "[REDACTED]")'],
    ['python getenv', "os.getenv('TOKEN', 'exampleTok3')", "os.getenv('TOKEN', '[REDACTED]')"],
    ['upper-case name assigned an environ.get fallback', 'API_TOKEN = os.environ.get("API_TOKEN", "py-fallback-tok3n-123")', 'API_TOKEN = os.environ.get("API_TOKEN", "[REDACTED]")'],
    ['upper-case name assigned a getenv fallback', "DB_PASSWORD = os.getenv('DB_PASSWORD', 'examplePw4')", "DB_PASSWORD = os.getenv('DB_PASSWORD', '[REDACTED]')"],
    ['env line still redacted', 'NPM_TOKEN=exampleNpmTok3n99 npm publish', 'NPM_TOKEN=[REDACTED] npm publish'],
    ['quoted env line still redacted', "export AWS_SECRET_ACCESS_KEY='exampleAwsSecret1'", "export AWS_SECRET_ACCESS_KEY='[REDACTED]'"],
    ['unquoted password= in a log', 'connect failed: host=db user=admin password=examplePassw0rd sslmode=require', 'connect failed: host=db user=admin password=[REDACTED] sslmode=require'],
    ['error prose', 'password authentication failed for user "admin" with password examplePassw0rd', 'password authentication failed for user "admin" with password [REDACTED]'],
  ]
  for (const [name, input, expected] of cases) {
    it(`redacts ${name}`, () => {
      const out = redactSecretValues(input)
      expect(out).toBe(expected)
      // Idempotent: the at-rest rewrite and the load-time edge scrub rely on it.
      expect(redactSecretValues(out)).toBe(out)
    })
  }

  // Built from parts, so no scanner takes a test's made-up token for a real one.
  const body = 'a1B2'.repeat(16)
  const hex = '0a1b'.repeat(16)
  const tokens: Array<[string, string]> = [
    ['Hugging Face', `hf_${body.slice(0, 34)}`],
    ['Hugging Face, an organisation', `api_org_${body.slice(0, 34)}`],
    ['SendGrid', `SG.${body.slice(0, 22)}.${body.slice(0, 43)}`],
    ['DigitalOcean', `dop_v1_${hex}`],
    ['DigitalOcean, OAuth', `doo_v1_${hex}`],
    ['Shopify', `shpat_${hex.slice(0, 32)}`],
    ['Shopify, a shared secret', `shpss_${hex.slice(0, 32)}`],
    ['Google, an access token', `ya29.${body}`],
    ['Google, a client secret', `GOCSPX-${body.slice(0, 28)}`],
    ['Slack, an app token', `xapp-1-${'A0B1C2D3'}-${'1234567890'}-${hex}`],
    ['Slack, a refresh token', `xoxe-1-${body}`],
  ]
  it.each(tokens)('redacts a token of %s', (_name, token) => {
    const out = redactSecretValues(`calls it with (${token}), then stops`)
    expect(out).toBe('calls it with ([REDACTED]), then stops')
    expect(redactSecretValues(out)).toBe(out)
  })

  it("redacts a Slack webhook's path, and keeps its host", () => {
    const out = redactSecretValues(`posts to https://hooks.slack.com/services/${'T0A1B2C3D'}/${'B0A1B2C3D'}/${body.slice(0, 24)} once`)
    expect(out).toBe('posts to https://hooks.slack.com/services/[REDACTED] once')
    expect(redactSecretValues(out)).toBe(out)
  })

  it.each(['DB_PASS', 'DBPASS', 'PG_PASS', 'dbPass', 'passwords'])('redacts %s=', (name) => {
    expect(redactSecretValues(`starts with ${name}=examplePassw0rd host=db`)).toBe(`starts with ${name}=[REDACTED] host=db`)
  })

  it('leaves names that only start like a token', () => {
    for (const text of ['hf_hub_download(repo)', 'SG.add_rule(group)', 'shpat_ is a prefix', 'https://hooks.slack.com/services/ is the host', 'bypass=1', 'tests pass=12 fail=0', 'compass=north', '"pgpass": "1.0.5"', 'xapp-1-deployment-6d4b75c9f8-x2k4q', 'api_org_settings_page']) expect(redactSecretValues(text)).toBe(text)
  })

  it('leaves code that carries no literal alone', () => {
    for (const text of [
      'function login(user: string, password: string): Promise<void>',
      'const token = req.headers.authorization',
      'token: req.headers["x-token"],',
      'if (password === "") return',
      'if (token == "") return',
      'const password = ""',
      'const apiKey = `${prefix}-${suffix}`',
      'const tokenizer = "bert-base"',
      'const password_reset_url = "https://example.com/reset"',
      'const s = process.env.SECRET || defaultSecret',
      'Send a password reset email',
      'log in with password authentication enabled',
      'password authentication failed for user "admin"',
      'const onToken = (token) => "x"',
      'SECRET_KEY = os.environ["SECRET_KEY"]',
      'API_KEY = load_key()',
    ]) {
      expect(redactSecretValues(text)).toBe(text)
    }
  })

  it('runs on an evidence snippet', () => {
    const line = '  const db = new Client({ password: "examplePassw0rd", host: "db" })'
    const out = clipEvidence(line)
    expect(out).not.toContain('examplePassw0rd')
    expect(out).toContain('password: "[REDACTED]"')
  })
})
