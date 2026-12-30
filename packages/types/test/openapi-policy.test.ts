import { describe, it, expect } from 'vitest'
import {
  ApplicablePolicySchema,
  DivergenceSchema,
  DivergenceTypeSchema,
  PolicyFileSchema,
  PolicyViolationSchema,
} from '../src/index.js'

// The `openapi` rule type and the three OpenAPI divergence types (ADR-297).

describe('the openapi rule', () => {
  const policy = (rule: Record<string, unknown>) => ({
    version: 1,
    policies: [{ id: 'spec', name: 'users implements its spec', severity: 'error', rule: { type: 'openapi', ...rule } }],
  })

  it('takes a required spec path, an optional service and optional checks', () => {
    expect(PolicyFileSchema.safeParse(policy({ spec: 'api/openapi.yaml' })).success).toBe(true)
    expect(
      PolicyFileSchema.safeParse(policy({ spec: 'api/openapi.yaml', service: 'users', checks: ['unimplemented', 'violated'] })).success,
    ).toBe(true)
    expect(PolicyFileSchema.safeParse(policy({})).success).toBe(false)
    expect(PolicyFileSchema.safeParse(policy({ spec: '' })).success).toBe(false)
    expect(PolicyFileSchema.safeParse(policy({ spec: 'a.yaml', checks: ['bodies'] })).success).toBe(false)
    expect(PolicyFileSchema.safeParse(policy({ spec: 'a.yaml', checks: [] })).success).toBe(false)
  })

  it('is a rule type a violation and an applicable policy can name', () => {
    expect(
      PolicyViolationSchema.safeParse({
        id: 'spec:undeclared:users:GET /admin',
        policyId: 'spec',
        policyName: 'n',
        severity: 'error',
        onViolation: 'alert',
        ruleType: 'openapi',
        subject: { nodeId: 'route:users:GET /admin' },
        message: 'm',
        observedAt: '2026-12-14T00:00:00.000Z',
      }).success,
    ).toBe(true)
    expect(
      ApplicablePolicySchema.safeParse({
        policyId: 'spec',
        policyName: 'n',
        severity: 'error',
        onViolation: 'alert',
        ruleType: 'openapi',
        match: 'subject',
        reason: 'r',
      }).success,
    ).toBe(true)
  })
})

describe('the OpenAPI divergence types', () => {
  const base = {
    source: 'service:users',
    confidence: 0.9,
    reason: 'r',
    recommendation: 'rec',
    operation: { method: 'GET', template: '/users/{id}', operationId: 'getUser' },
    specFile: 'api/openapi.yaml',
    specLine: 12,
    specProvenance: 'declared',
  }

  it('are three more values of the type enum', () => {
    expect(DivergenceTypeSchema.options.slice(-3)).toEqual(['spec-unimplemented', 'spec-undeclared', 'spec-violated'])
  })

  it('carry the operation, the spec file and line, and a provenance per side', () => {
    expect(DivergenceSchema.safeParse({ ...base, type: 'spec-unimplemented', target: 'service:users' }).success).toBe(true)
    expect(
      DivergenceSchema.safeParse({ ...base, type: 'spec-undeclared', target: 'route:users:GET /admin', routeProvenance: 'OBSERVED' }).success,
    ).toBe(true)
    expect(
      DivergenceSchema.safeParse({
        ...base,
        type: 'spec-violated',
        target: 'route:users:GET /users/:id',
        routeProvenance: 'OBSERVED',
        statusCode: 418,
        count: 3,
      }).success,
    ).toBe(true)
  })

  it('refuses a route side other than EXTRACTED or OBSERVED, a spec side other than declared, and a missing code', () => {
    expect(
      DivergenceSchema.safeParse({ ...base, type: 'spec-undeclared', target: 'r', routeProvenance: 'STALE' }).success,
    ).toBe(false)
    expect(
      DivergenceSchema.safeParse({ ...base, type: 'spec-unimplemented', target: 's', specProvenance: 'EXTRACTED' }).success,
    ).toBe(false)
    expect(
      DivergenceSchema.safeParse({ ...base, type: 'spec-violated', target: 'r', routeProvenance: 'OBSERVED', count: 1 }).success,
    ).toBe(false)
    expect(DivergenceSchema.safeParse({ ...base, type: 'spec-unimplemented', target: 's', specLine: 0 }).success).toBe(false)
  })
})
