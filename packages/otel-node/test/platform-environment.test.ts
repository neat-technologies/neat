import { describe, it, expect } from 'vitest'
import { applyPlatformEnvironment, platformEnvironment } from '../src/env.js'

// #2657: the environment the hosting platform reports, only when the app is proven to run there. Variable names are
// the ones measured on the issue; the values here are made up.

const label = (env: Record<string, string | undefined>) => {
  const e = { ...env }
  applyPlatformEnvironment(e)
  return e.OTEL_RESOURCE_ATTRIBUTES
}
const VERCEL_RUNNING = { VERCEL_DEPLOYMENT_ID: 'dpl_x', VERCEL_REGION: 'fra1' }
const RAILWAY_RUNNING = { RAILWAY_DEPLOYMENT_ID: 'd-1' }

describe('the environment from the platform (#2657)', () => {
  it('labels a running Vercel deployment from VERCEL_TARGET_ENV, else VERCEL_ENV', () => {
    expect(label({ ...VERCEL_RUNNING, VERCEL_ENV: 'production' })).toBe('deployment.environment.name=production')
    expect(label({ ...VERCEL_RUNNING, VERCEL_ENV: 'preview' })).toBe('deployment.environment.name=preview')
    expect(label({ ...VERCEL_RUNNING, VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' })).toBe('deployment.environment.name=staging')
  })

  it('labels a running Railway deployment from RAILWAY_ENVIRONMENT_NAME, proven by a deployment or replica id', () => {
    expect(label({ ...RAILWAY_RUNNING, RAILWAY_ENVIRONMENT_NAME: 'production' })).toBe('deployment.environment.name=production')
    expect(label({ RAILWAY_REPLICA_ID: 'r-1', RAILWAY_ENVIRONMENT_NAME: 'staging' })).toBe('deployment.environment.name=staging')
  })

  it('never labels a laptop: vercel dev, a pulled .env, railway run', () => {
    // `vercel dev` sets the region but no deployment id.
    expect(label({ VERCEL_REGION: 'dev1', VERCEL_ENV: 'development' })).toBeUndefined()
    // `vercel env pull` / `env run` into a local run: the platform's names, including production, but no proof.
    expect(label({ VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' })).toBeUndefined()
    // A Vercel build has a deployment id but no region.
    expect(label({ VERCEL_DEPLOYMENT_ID: 'dpl_x', VERCEL_ENV: 'production' })).toBeUndefined()
    // `railway run` sets the environment's name but no deployment or replica id.
    expect(label({ RAILWAY_ENVIRONMENT_NAME: 'production' })).toBeUndefined()
  })

  it('never defaults to production: proof with no name, or an empty one, adds nothing', () => {
    expect(label({ ...VERCEL_RUNNING })).toBeUndefined()
    expect(label({ ...RAILWAY_RUNNING, RAILWAY_ENVIRONMENT_NAME: '  ' })).toBeUndefined()
    expect(platformEnvironment({})).toBeUndefined()
  })

  it("keeps the customer's label, and appends to what OTEL_RESOURCE_ATTRIBUTES already holds", () => {
    expect(label({ ...VERCEL_RUNNING, VERCEL_ENV: 'production', OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment=staging' })).toBe('deployment.environment=staging')
    expect(label({ ...VERCEL_RUNNING, VERCEL_ENV: 'production', OTEL_RESOURCE_ATTRIBUTES: 'service.name=web, deployment.environment.name=qa' })).toBe('service.name=web, deployment.environment.name=qa')
    expect(label({ ...RAILWAY_RUNNING, RAILWAY_ENVIRONMENT_NAME: 'production', OTEL_RESOURCE_ATTRIBUTES: 'service.name=web,team=core' })).toBe('service.name=web,team=core,deployment.environment.name=production')
  })

  it('percent-encodes a name with characters the variable reserves', () => {
    expect(label({ ...RAILWAY_RUNNING, RAILWAY_ENVIRONMENT_NAME: 'pr 12, a=b' })).toBe('deployment.environment.name=pr%2012%2C%20a%3Db')
  })
})
