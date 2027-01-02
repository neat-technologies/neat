import {
  parseConnectionString,
  resolveEnvVar,
  schemeToEngine,
  type DbConfig,
} from './shared.js'
import { standInHost } from '../../identity/database.js'
import { locatePrismaSchema } from './prisma-schema.js'
import { recordExtractionError } from '../errors.js'
import { firstBlock } from '../linear-scan.js'

// Prisma's schema file declares datasources of the form:
//
//   datasource db {
//     provider = "postgresql"
//     url      = env("DATABASE_URL")
//   }
//
// We match the provider directly. The url is almost always an env() indirection,
// so we resolve the referenced variable from the service's .env to recover the
// real host — that keys the DatabaseNode on the same host the dotenv parser
// mints, so the two fuse to one declared node instead of a placeholder twin
// (ADR-141). Only when the url is a literal, or the env var is absent, do we
// fall back (literal parse, then a deterministic per-service placeholder).
//
// The schema is wherever Prisma itself would look (`resolvePrismaSchema`): a
// `prisma.config.ts`, `package.json`'s `prisma.schema`, then the defaults. In a
// multi-file schema the datasource is in one of the files; that file is cited.
export async function parse(serviceDir: string): Promise<DbConfig[]> {
  const schema = await locatePrismaSchema(serviceDir)
  if (!schema) return []
  if ('unresolved' in schema) {
    // A computed config schema: read nothing rather than a schema Prisma would
    // not use, and say so in extraction health (static-extraction.md).
    recordExtractionError('prisma schema', schema.file, new Error(schema.unresolved))
    return []
  }

  let schemaPath = ''
  let body: string | undefined
  for (const file of schema.files) {
    body = firstBlock(file.content, /datasource\s+\w+\s*\{/g, '}')
    if (body !== undefined) {
      schemaPath = file.path
      break
    }
  }
  if (body === undefined) return []

  const providerMatch = body.match(/provider\s*=\s*"([^"]+)"/)
  if (!providerMatch) return []
  const engine = schemeToEngine(providerMatch[1]!)
  if (!engine) return []

  const urlMatch = body.match(/url\s*=\s*"([^"]+)"/)
  if (urlMatch) {
    const config = parseConnectionString(urlMatch[1]!)
    if (config) return [{ ...config, sourceFile: schemaPath }]
  }

  const envMatch = body.match(/url\s*=\s*env\(\s*"([^"]+)"\s*\)/)
  if (envMatch) {
    const resolved = await resolveEnvVar(serviceDir, envMatch[1]!)
    if (resolved) {
      const config = parseConnectionString(resolved)
      if (config) return [{ ...config, sourceFile: schemaPath }]
    }
  }

  return [
    {
      host: standInHost(engine, 'prisma'),
      database: '',
      engine,
      engineVersion: 'unknown',
      sourceFile: schemaPath,
    },
  ]
}

export const prismaParser = { name: 'prisma', parse }
