import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isOwnSecret, isPlaceholder, madeUpSecret, parseEnvFile, readAddedSettings, readSettings } from '../src/sandbox/example-settings.js'

// Shapes taken from public repos' example files, with made-up names.
const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true })
})
async function checkout(files: Record<string, string>, untracked: Record<string, string> = {}): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-example-'))
  dirs.push(dir)
  const write = async (all: Record<string, string>): Promise<void> => {
    for (const [name, text] of Object.entries(all)) {
      await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
      await fs.writeFile(path.join(dir, name), text)
    }
  }
  await write(files)
  for (const args of [['init', '-q'], ['add', '-A', '-f'], ['-c', 'user.email=t@neat.local', '-c', 'user.name=t', 'commit', '-qm', 'x', '--allow-empty']]) expect(spawnSync('git', args, { cwd: dir }).status).toBe(0)
  await write(untracked)
  return dir
}
const settingsOf = async (example: string, more: Record<string, string> = {}) => (await readSettings(await checkout({ '.env.example': example, ...more })))!

describe('reading an example file', () => {
  it('reads export, quotes, trailing comments and a value built from others', () => {
    expect(parseEnvFile(`# a\nexport A=1\nB="two words" # note\nC='#x'\nD=4 # four\nE=\nF="a=b"\nG=postgres://\${A}:p@h/\${B2}\nnot a line\n`)).toEqual({
      A: '1', B: 'two words', C: '#x', D: '4', E: '', F: 'a=b', G: 'postgres://1:p@h/${B2}',
    })
  })

  it.each(['', '***', '*', 'sk_test_***', '<USER-HERE>', 'postgres://[USERNAME]:x@h', 'your-api-key', 'gsk_your_key'])('reads %j as a placeholder', (v) => expect(isPlaceholder(v)).toBe(true))
  it.each(['[]', '["a"]', 'false', 'a<b', 'supersecret', '0'])('reads %j as a value', (v) => expect(isPlaceholder(v)).toBe(false))

  it.each(['AUTH_SECRET', 'NEXTAUTH_SECRET', 'JWT_ACCESS_SECRET', 'SECRET_KEY_BASE', 'COOKIE_SECRET', 'APP_KEY'])('takes %s as the app’s own', (n) => expect(isOwnSecret(n)).toBe(true))
  it.each(['STRIPE_SECRET_KEY', 'SECRET_ACCESS_KEY', 'ACCESS_KEY_ID', 'OPENAI_API_KEY', 'AUTH_DISCORD_SECRET', 'WEBHOOK_SECRET', 'AUTH_TOKEN', 'API_KEY', 'SMTP_PASSWORD'])('never takes %s', (n) => expect(isOwnSecret(n)).toBe(false))
})

describe("a run's settings (neat#2485)", () => {
  it('points the address at its own database, makes up the app’s own secret, and leaves an outside key', async () => {
    const s = await settingsOf('POSTGRES_URL=postgresql://***\nPAY_SECRET_KEY=sk_test_***\nBASE_URL=http://localhost:3000\nAUTH_SECRET=***\n')
    expect(s.env).toEqual({ POSTGRES_URL: 'postgresql://neat:neat@localhost:5432/neat', PAY_SECRET_KEY: 'sk_test_***', BASE_URL: 'http://localhost:3000', AUTH_SECRET: madeUpSecret('AUTH_SECRET') })
    expect(s).toMatchObject({ exampleFile: '.env.example', madeUp: ['AUTH_SECRET'], left: ['PAY_SECRET_KEY'], otherDatabases: [], database: { user: 'neat', databases: ['neat'] } })
    expect(parseEnvFile(s.file!)).toEqual(s.env)
  })

  it.each([
    ['postgres://real:pa55@db.example.com:6543/prod?sslmode=require&schema=app', 'postgres://real:pa55@localhost:5432/prod?schema=app'],
    ['postgresql+asyncpg://u:p@db/one', 'postgresql+asyncpg://u:p@localhost:5432/one'],
    ['postgres://a:b@c@evil.example.com/x', 'postgres://a:neat@localhost:5432/x'],
    ['postgres://evil.example.com', 'postgres://neat:neat@localhost:5432/neat'],
    ['postgres://u:p@h1,h2/x?host=evil.example.com', 'postgres://u:p@localhost:5432/x'],
    ['postgresql://<USER>:<PASS>@localhost:5432/<DATABASE NAME>', 'postgresql://neat:neat@localhost:5432/neat'],
  ])('never keeps the host of %s', async (from, to) => {
    expect((await settingsOf(`DATABASE_URL="${from}"\n`)).env['DATABASE_URL']).toBe(to)
  })

  it('gives a second address a database of its own, with the same user', async () => {
    const s = await settingsOf('DATABASE_URL=postgres://u:p@h/app\nTEST_DATABASE_URL=postgres://x:y@h/app_test\n')
    expect(s.env['TEST_DATABASE_URL']).toBe('postgres://u:p@localhost:5432/app_test')
    expect(s.database!.databases).toEqual(['app', 'app_test'])
  })

  it('fills settings given in parts, and a blank address beside them', async () => {
    const s = await settingsOf('DATABASE_TYPE=postgres\nDATABASE_HOST=postgres\nDATABASE_PORT=5433\nDATABASE_USERNAME=root\nDATABASE_PASSWORD=secret\nDATABASE_NAME=api\nDATABASE_URL=\n')
    expect(s.env).toMatchObject({ DATABASE_HOST: 'localhost', DATABASE_PORT: '5432', DATABASE_USERNAME: 'root', DATABASE_NAME: 'api', DATABASE_URL: 'postgresql://root:secret@localhost:5432/api' })
  })

  it('reads the repo for which database a bare name means', async () => {
    const prisma = (p: string): Record<string, string> => ({ 'prisma/schema.prisma': `datasource db {\n  provider = "${p}"\n  url = env("DATABASE_URL")\n}\n` })
    expect((await settingsOf('DATABASE_URL=\n', prisma('postgresql'))).database).not.toBeNull()
    expect(await settingsOf('DATABASE_URL=\n', prisma('mysql'))).toMatchObject({ database: null, otherDatabases: ['MySQL'], left: ['DATABASE_URL'] })
    expect(await settingsOf('MONGO_URI=mongodb://localhost/x\n')).toMatchObject({ database: null, otherDatabases: ['MongoDB'] })
    expect((await settingsOf('DATABASE_URL=file:./dev.db\n', prisma('sqlite'))).env['DATABASE_URL']).toBe('file:./dev.db')
  })

  it('takes the example that names Postgres when there are several', async () => {
    const dir = await checkout({ 'env-example-document': 'DATABASE_URL=mongodb://mongo/x\n', 'env-example-relational': 'DATABASE_URL=postgres://a:b@postgres/x\n' })
    expect((await readSettings(dir))!.exampleFile).toBe('env-example-relational')
  })

  it('orders the sources: qa.json, the app’s compose service, then the example', async () => {
    const compose = 'services:\n  web:\n    build: .\n    environment:\n      A: compose\n      B: "${B_FROM:-fallback}"\n      C: ${UNSET}\n      D: compose\n  pg:\n    image: postgres:16\n  other:\n    build: ./other\n    environment: [E=other]\n'
    const s = await settingsOf('A=example\nD=example\nF=example\n', { 'compose.yaml': compose, '.neat/qa.json': JSON.stringify({ app: { env: { D: 'qa' } } }) })
    expect(s.env).toEqual({ A: 'compose', B: 'fallback', D: 'qa', F: 'example' })
    expect(s.database!.aliases).toEqual(['pg'])
  })

  it('keeps what would steer the runtime or the install out of the environment, and in the file', async () => {
    const s = await settingsOf('NODE_ENV=production\nPORT=9\nHOST=localhost\nNODE_OPTIONS=--x\nnpm_config_registry=http://x\nPATH=/x\nA=1\n')
    expect(s.env).toEqual({ A: '1', HOST: '0.0.0.0' })
    expect(parseEnvFile(s.file!)).toMatchObject({ NODE_ENV: 'production', PORT: '9', HOST: 'localhost' })
  })

  it('never reads a .neat/qa.json git ignores, or one behind a link', async () => {
    const qa = JSON.stringify({ app: { env: { LEAK: '1' } } })
    const ignored = await checkout({ '.env.example': 'A=1\n', '.gitignore': '.neat\n' }, { '.neat/qa.json': qa })
    expect((await readSettings(ignored))!.env).toEqual({ A: '1' })
    for (const [link, to] of [['.neat/qa.json', '../secret.json'], ['.neat', 'real']]) {
      const dir = await checkout({ '.env.example': 'A=1\n', 'secret.json': qa, 'real/qa.json': qa })
      await fs.mkdir(path.dirname(path.join(dir, link!)), { recursive: true })
      await fs.symlink(to!, path.join(dir, link!))
      spawnSync('git', ['add', '-A', '-f'], { cwd: dir })
      expect((await readSettings(dir))!.env).toEqual({ A: '1' })
    }
  })

  it('never reads a real env file, an untracked example, a link or the host', async () => {
    process.env['NEAT_EXAMPLE_HOST_ONLY'] = 'host'
    try {
      expect(await readSettings(await checkout({ '.env': 'A=1\n', '.env.test': 'B=1\n', '.env.production': 'C=1\n' }, { '.env.example': 'D=1\n', '.env.local': 'E=1\n' }))).toBeNull()
      const dir = await checkout({ secret: 'A=1\n' })
      await fs.symlink('secret', path.join(dir, '.env.example'))
      spawnSync('git', ['add', '-A'], { cwd: dir })
      expect(await readSettings(dir)).toBeNull()
      expect((await settingsOf('X=${NEAT_EXAMPLE_HOST_ONLY}\n')).env['X']).toBe('${NEAT_EXAMPLE_HOST_ONLY}')
    } finally {
      delete process.env['NEAT_EXAMPLE_HOST_ONLY']
    }
  })
})

describe('an address that leads to a database outside the run (neat#2496)', () => {
  it.each<[string, string]>([
    ['DB_URLS', '["postgres://u:p@real.example.com/a"]'],
    ['STORE_URL', 'jdbc:postgresql://real.example.com/app'],
    ['STORE_URL', 'jdbc:oracle:thin:@real.example.com:1521:x'],
    ['X_URL', 'prisma+postgres://real.example.com/?api_key=k'],
    ['MONGO', 'mongodb+srv://u:p@real.example.com/app'],
    ['MYSQL_URL', 'mysql://u:p@real.example.com/app'],
    ['CACHE', 'rediss://:p@real.example.com:6379'],
    ['REPLICAS', 'mongodb://localhost:27017,real.example.com:27017/app'],
    ['DSN', 'host=real.example.com user=u password=p'],
    ['REDIS_HOST', 'real.example.com'],
    ['SUPABASE_DB_HOST', 'real.example.com'],
    ['MYSQL_REPLICA_HOSTS', 'localhost,real.example.com:3306'],
    ['REDIS_URL', 'real.example.com:6379'],
    ['TURSO_DATABASE_URL', 'https://real.example.com'],
  ])('leaves out %s=%s, and says its name', async (name, value) => {
    const s = await settingsOf(`MODE=1\n${name}='${value}'\n`)
    expect(s.env).toEqual({ MODE: '1' })
    expect(s.file).toBe('MODE=1\n')
    expect(s.dropped).toEqual([name])
  })

  it.each<[string, string]>([
    ['REDIS_URL', 'redis://localhost:6379'],
    ['REDIS_HOST', '127.0.0.1'],
    ['MONGO_URI', 'mongodb://u:p@127.0.0.1:27017/app'],
    ['CACHE_URL', 'redis://[::1]:6379'],
    ['DATABASE_URL', 'file:./dev.db'],
    ['DATABASE_URL', 'sqlite:///./dev.db'],
    ['DB_SOCKET_HOST', '/var/run/db'],
    ['BASE_URL', 'https://app.example.com'],
    ['SMTP_HOST', 'mail.example.com'],
  ])('keeps %s=%s', async (name, value) => {
    const s = await settingsOf(`${name}=${value}\n`)
    expect(s.env).toEqual({ [name]: value })
    expect(s.dropped).toEqual([])
  })

  it('points a host beside a Postgres address at the run’s own database', async () => {
    const s = await settingsOf('DATABASE_URL=postgres://u:p@real.example.com/app\nDB_HOST=real.example.com\n')
    expect(s.env).toEqual({ DATABASE_URL: 'postgres://u:p@localhost:5432/app', DB_HOST: 'localhost' })
  })
})

describe('the settings a change adds to its example', () => {
  const both = async (base: string, head: string, onSettings = false) => readAddedSettings(await checkout({ '.env.example': base }), await checkout({ '.env.example': head }), onSettings)

  it('counts only new names, never a changed value', async () => {
    expect(await both('A=1\n', 'A=2\n')).toBeNull()
    const r = await both('A=1\n', 'A=2\nNEW_MODE=fast\nMAIL_API_KEY=\nAPP_SECRET=\n')
    expect(r).toMatchObject({ added: ['NEW_MODE', 'MAIL_API_KEY', 'APP_SECRET'], noValue: ['MAIL_API_KEY'] })
    expect(r!.settings.env).toEqual({ NEW_MODE: 'fast', MAIL_API_KEY: '', APP_SECRET: madeUpSecret('APP_SECRET') })
  })

  it("adds them to base's settings when base ran on those, with base's values", async () => {
    const r = await both('A=1\nDATABASE_URL=postgres://u:p@h/x\n', 'A=2\nDATABASE_URL=postgres://u:p@h/x\nNEW_MODE=fast\n', true)
    expect(r!.settings.env).toEqual({ A: '1', DATABASE_URL: 'postgres://u:p@localhost:5432/x', NEW_MODE: 'fast' })
  })
})
