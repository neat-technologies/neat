import { describe, expect, it } from 'vitest'
import { MCP_TOOL_NAMES } from '@neat.is/types'
import { hiddenTools, sessionLeadEnabled, TOOL_FAMILIES, TOOL_GROUPS } from '../src/session-surface.js'

// #1610: opt-in switches for a lean, cache-stable session. Defaults are the
// full surface, so these only bite when set.

describe('lean session switches', () => {
  it('unset shows the default families and hides the opt-in ops family; all shows everything', () => {
    const def = hiddenTools({})
    for (const t of TOOL_FAMILIES.ops) expect(def.has(t)).toBe(true)
    expect(def.has('ask')).toBe(false)
    expect(def.has('check_policies')).toBe(false)
    // One policy tool (ADR-297 decision 8): policy_read is folded into check_policies.
    expect(TOOL_FAMILIES.policy).toEqual(['check_policies'])
    expect(MCP_TOOL_NAMES).not.toContain('policy_read')
    expect(hiddenTools({ NEAT_MCP_TOOLS: 'all' }).size).toBe(0)
    // Empty and unknown values fall back to the default set, never an empty surface.
    expect([...hiddenTools({ NEAT_MCP_TOOLS: '' })].sort()).toEqual([...def].sort())
  })

  it('a default session shows the connector tools only once NEAT_CP_URL and NEAT_API_KEY are set (#2271)', () => {
    const cp = { NEAT_CP_URL: 'https://cp.example', NEAT_API_KEY: 'neat_pat_x' }
    for (const t of TOOL_GROUPS.connectors) {
      expect(hiddenTools({}).has(t)).toBe(true)
      expect(hiddenTools({ NEAT_CP_URL: 'https://cp.example' }).has(t)).toBe(true)
      expect(hiddenTools({ NEAT_API_KEY: '  ' , NEAT_CP_URL: 'https://cp.example' }).has(t)).toBe(true)
      expect(hiddenTools(cp).has(t)).toBe(false)
      // Over HTTP too, and naming the family registers it whatever the config.
      expect(hiddenTools(cp, { remote: true }).has(t)).toBe(false)
      expect(hiddenTools({}, { remote: true }).has(t)).toBe(true)
      expect(hiddenTools({ NEAT_MCP_TOOLS: 'connectors' }).has(t)).toBe(false)
      expect(hiddenTools({ NEAT_MCP_TOOLS: 'all' }).has(t)).toBe(false)
    }
    // Recon stays on by default either way (the ruling: Recon is the product).
    for (const t of TOOL_FAMILIES.recon) expect(hiddenTools({}).has(t)).toBe(false)
    // Only the connector family moves.
    expect(hiddenTools({}).size - hiddenTools(cp).size).toBe(TOOL_GROUPS.connectors.length)
  })

  it('core exposes the read families and hides extend, connectors, attach, and the opt-in ops and sessions', () => {
    const hidden = hiddenTools({ NEAT_MCP_TOOLS: 'core' })
    expect([...hidden].sort()).toEqual(
      [
        ...TOOL_GROUPS.extend,
        ...TOOL_GROUPS.connectors,
        ...TOOL_FAMILIES.ops,
        ...TOOL_FAMILIES.sessions,
        ...TOOL_FAMILIES.attach,
      ].sort(),
    )
    for (const name of hidden) expect(MCP_TOOL_NAMES).toContain(name)
    for (const kept of ['ask', 'investigate', 'get_incident_card', 'get_root_cause', 'check_policies']) {
      expect(hidden.has(kept as never)).toBe(false)
    }
  })

  it('over HTTP the extend family is on only when the value is all or names extend', () => {
    const ext = TOOL_GROUPS.extend
    const on = (env: Record<string, string>) => ext.every((t) => !hiddenTools(env, { remote: true }).has(t))
    const off = (env: Record<string, string>) => ext.every((t) => hiddenTools(env, { remote: true }).has(t))
    expect(off({})).toBe(true)
    expect(off({ NEAT_MCP_TOOLS: 'navigaton' })).toBe(true)
    expect(off({ NEAT_MCP_TOOLS: 'investigation,ops' })).toBe(true)
    expect(off({ NEAT_MCP_TOOLS: 'core' })).toBe(true)
    expect(on({ NEAT_MCP_TOOLS: 'all' })).toBe(true)
    expect(on({ NEAT_MCP_TOOLS: 'core,extend' })).toBe(true)
    expect(on({ NEAT_MCP_TOOLS: 'investigation, extend' })).toBe(true)
    // `legacy` is taken out first: alone it reads as unset, beside `all` or `extend` it changes nothing.
    expect(off({ NEAT_MCP_TOOLS: 'legacy' })).toBe(true)
    expect(on({ NEAT_MCP_TOOLS: 'all,legacy' })).toBe(true)
    expect(on({ NEAT_MCP_TOOLS: 'legacy, all' })).toBe(true)
    expect(on({ NEAT_MCP_TOOLS: 'core,extend,legacy' })).toBe(true)
    expect(off({ NEAT_MCP_TOOLS: 'core,legacy' })).toBe(true)
    // Locally nothing changes: an unknown value still falls back to the default set, extend included.
    expect(ext.every((t) => !hiddenTools({ NEAT_MCP_TOOLS: 'navigaton' }).has(t))).toBe(true)
  })

  it('the session-start lead is on by default; 0 or false turns it off', () => {
    expect(sessionLeadEnabled({})).toBe(true)
    expect(sessionLeadEnabled({ NEAT_SESSION_LEAD: '1' })).toBe(true)
    expect(sessionLeadEnabled({ NEAT_SESSION_LEAD: '0' })).toBe(false)
    expect(sessionLeadEnabled({ NEAT_SESSION_LEAD: 'false' })).toBe(false)
  })

  it('every manifest tool belongs to exactly one family', () => {
    const counts = new Map<string, number>()
    for (const tools of Object.values(TOOL_FAMILIES)) {
      for (const t of tools) counts.set(t, (counts.get(t) ?? 0) + 1)
    }
    for (const name of MCP_TOOL_NAMES) expect(counts.get(name), `${name} is in no family`).toBe(1)
    for (const [t, n] of counts) {
      expect(MCP_TOOL_NAMES, `${t} is a family member but not in the manifest`).toContain(t)
      expect(n, `${t} is in ${n} families`).toBe(1)
    }
  })

  it('the attach family is on by default over stdio and never registered over HTTP (ADR-305)', () => {
    for (const t of TOOL_FAMILIES.attach) expect(hiddenTools({}).has(t)).toBe(false)
    // Over HTTP no switch turns it on: not the default, not `all`, not naming it.
    for (const value of [undefined, 'all', 'attach', 'attach,extend']) {
      const hidden = hiddenTools(value === undefined ? {} : { NEAT_MCP_TOOLS: value }, { remote: true })
      for (const t of TOOL_FAMILIES.attach) expect(hidden.has(t), `${t} over HTTP with NEAT_MCP_TOOLS=${value}`).toBe(true)
    }
    // Extend keeps its own rule: off over HTTP unless named.
    expect(hiddenTools({ NEAT_MCP_TOOLS: 'extend' }, { remote: true }).has('neat_apply_extension')).toBe(false)
  })

  it('NEAT_MCP_TOOLS names the families to expose; everything else is hidden', () => {
    const sec = hiddenTools({ NEAT_MCP_TOOLS: 'security' })
    for (const t of TOOL_FAMILIES.security) expect(sec.has(t)).toBe(false)
    expect(sec.has('ask')).toBe(true)
    expect(sec.has('investigate')).toBe(true)

    const pair = hiddenTools({ NEAT_MCP_TOOLS: 'investigation, security' })
    expect(pair.has('investigate')).toBe(false)
    expect(pair.has('get_reachable_cves')).toBe(false)
    expect(pair.has('ask')).toBe(true)

    // A value that names no real family falls back to the default set.
    expect([...hiddenTools({ NEAT_MCP_TOOLS: 'nonsense' })].sort()).toEqual([...hiddenTools({})].sort())
  })
})
