import { describe, expect, it } from 'vitest'
import { GATE_UNKNOWN_REASON_SIDE, UiCandidateListSchema, type UiFlowRecording } from '@neat.is/types'
import {
  destructiveClass,
  notRunReason,
  parseUiFlowRecording,
  planUiReplays,
  screenKey,
  uiCandidates,
  uiReplayVerdict,
  type UiReplayOutcome,
} from '../src/sandbox/ui-flows.js'

// ADR-320, recon-ui-flows.md: a closed candidate list, recordings with anchors, and
// ui-replay's verdict over base and head with no model.

const node = (role: string, label: string, extra: Record<string, boolean> = {}) => ({ role, label, ...extra })

describe('uiCandidates (recon-ui-flows.md §1)', () => {
  it('lists pressable elements and fields by role and label, plus the fixed operations', () => {
    const list = uiCandidates(
      [node('button', 'See prices'), node('textbox', 'Pickup address'), node('link', 'Help'), node('heading', '')],
      { inputs: ['pickup'] },
    )
    expect(UiCandidateListSchema.parse(list)).toEqual(list)
    expect(list.candidates).toEqual([
      { kind: 'press', id: 'el:0', role: 'button', label: 'See prices' },
      { kind: 'fill', id: 'el:1:pickup', role: 'textbox', label: 'Pickup address', input: 'pickup' },
      { kind: 'press', id: 'el:2', role: 'link', label: 'Help' },
      { kind: 'operation', id: 'op:back', op: 'back' },
      { kind: 'operation', id: 'op:scroll-down', op: 'scroll-down' },
      { kind: 'operation', id: 'op:scroll-up', op: 'scroll-up' },
      { kind: 'operation', id: 'op:wait', op: 'wait' },
    ])
  })

  it('leaves out covered and hidden elements, keyboard keys, and destructive labels unless allowed', () => {
    const nodes = [
      node('button', 'Delete account'), node('button', 'Pay £40'), node('button', 'Pay as you go'),
      node('button', 'Covered', { covered: true }), node('button', 'Hidden', { hidden: true }),
      node('key', 'q'), node('button', 'Sign out'),
    ]
    const labels = (opts: Parameters<typeof uiCandidates>[1]) =>
      uiCandidates(nodes, opts).candidates.flatMap((c) => ('label' in c ? [c.label] : []))
    expect(labels({ keyboard: true })).toEqual(['Pay as you go'])
    expect(labels({ keyboard: true, allow: ['pay', 'logout'] })).toEqual(['Pay £40', 'Pay as you go', 'Sign out'])
    expect(destructiveClass('Confirm booking')).toBe('pay')
    expect(destructiveClass('Cancel lesson')).toBe('cancel')
    expect(destructiveClass('View lesson')).toBeUndefined()
    // Not destructive though they name a destructive word (neat-c7's review of #2275).
    for (const label of ['Remove filter', 'Undo delete', 'Purchase history', 'Send verification code', 'Pay-as-you-go', 'Resend link']) {
      expect(destructiveClass(label), label).toBeUndefined()
    }
    // A real action that only mentions one of those words stays destructive (neat-c7's review of #2279).
    for (const [label, cls] of [
      ['Delete account and history', 'delete'], ['Delete history', 'delete'], ['Delete link', 'delete'], ['Remove payment link', 'delete'],
      ['Send payment link', 'send'], ['Delete code', 'delete'], ['Cancel verification', 'cancel'], ['Buy with code', 'pay'],
      ['Checkout with promo code', 'pay'], ['Undo payment', 'pay'], ['Undo-delete everything', 'delete'],
    ] as const) {
      expect(destructiveClass(label), label).toBe(cls)
    }
    for (const [label, cls] of [['Delete account', 'delete'], ['Remove item', 'delete'], ['Pay now', 'pay'], ['Send message', 'send'], ['Log out', 'logout']] as const) {
      expect(destructiveClass(label), label).toBe(cls)
    }
  })

  it('offers Enter after a fill, and typing and hiding the keyboard while it is up, never a value', () => {
    const ids = uiCandidates([], { inputs: ['pickup'], keyboard: true, afterFill: true }).candidates.map((c) => c.id)
    expect(ids).toEqual(['op:enter', 'op:type:pickup', 'op:hide-keyboard', 'op:back', 'op:scroll-down', 'op:scroll-up', 'op:wait'])
  })

  it('keys a screen by its sorted role|label lines, the same however the tree orders them', () => {
    const a = [node('button', 'A'), node('link', 'B')]
    expect(screenKey(a)).toBe(screenKey([...a].reverse()))
    expect(screenKey(a)).toMatch(/^[0-9a-f]{12}$/)
    expect(screenKey(a)).not.toBe(screenKey([node('button', 'A')]))
  })
})

const recording = (over: Partial<UiFlowRecording> = {}): UiFlowRecording => ({
  version: 1, name: 'book-trial', platform: 'web', start: '/book', inputs: { pickup: 'NR2 4AB' }, accounts: [], allow: [], reach: [],
  steps: [{ op: 'fill', role: 'textbox', label: 'Pickup address', input: 'pickup' }, { op: 'press', role: 'button', label: 'See prices' }],
  anchors: { present: [{ role: 'heading', label: 'Trial lesson' }], absent: [] },
  ...over,
})

describe('parseUiFlowRecording (recon-ui-flows.md §2)', () => {
  it('reads a whole recording, defaults included', () => {
    const r = parseUiFlowRecording(JSON.stringify(recording()))
    expect(r).toEqual({ ok: true, recording: recording() })
  })

  it('refuses a partial or loose recording', () => {
    const bad = [
      'not json',
      JSON.stringify({ ...recording(), anchors: { present: [], absent: [] } }),
      JSON.stringify({ ...recording(), steps: [{ op: 'fill', role: 'textbox', label: 'X', input: 'undeclared' }] }),
      JSON.stringify({ ...recording(), steps: [{ op: 'press', role: 'button', label: 'X', ref: 'e12' }] }),
      JSON.stringify({ ...recording(), name: 'Bad Name' }),
      JSON.stringify({ ...recording(), extra: true }),
    ]
    for (const text of bad) expect(parseUiFlowRecording(text).ok, text.slice(0, 60)).toBe(false)
  })

  it('refuses a credential in its inputs: accounts come from the run', () => {
    const r = parseUiFlowRecording(JSON.stringify(recording({ inputs: { pickup: 'NR2 4AB', token: 'ghp_' + 'a'.repeat(36) } })))
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.issues.join(' ')).toMatch(/inputs\.token: looks like a credential/)
  })
})

describe('planUiReplays (recon-ui-flows.md §4)', () => {
  it("runs base's recordings even when head deletes them, head's additions on both sides, and flags a changed anchor", () => {
    const kept = recording({ name: 'kept' })
    const repaired = recording({ name: 'repaired' })
    const moved = { ...repaired, steps: [{ op: 'press' as const, role: 'button', label: 'See all prices' }] }
    const reExpected = recording({ name: 'reexpected' })
    const loosened = { ...reExpected, anchors: { present: [{ role: 'heading', label: 'Something else' }], absent: [] } }
    const added = recording({ name: 'added' })
    const plans = planUiReplays([kept, repaired, reExpected], [moved, loosened, added])
    expect(plans.map((p) => [p.name, p.base === p.head, p.expectationChanged])).toEqual([
      ['added', true, false],
      ['kept', true, false],
      ['reexpected', false, true],
      ['repaired', false, false],
    ])
    expect(plans.find((p) => p.name === 'kept')!.head).toBe(kept)
  })
})

describe('uiReplayVerdict (recon-ui-flows.md §4)', () => {
  const plan = (name: string, expectationChanged = false) => {
    const r = recording({ name })
    return { name, base: r, head: r, expectationChanged }
  }
  const passed = { status: 'passed' as const }
  const outcome = (name: string, base: UiReplayOutcome['base'], head: UiReplayOutcome['head'], changed = false): UiReplayOutcome =>
    ({ plan: plan(name, changed), base, head })

  it('fails only on a flow that passed on base and not on head', () => {
    const v = uiReplayVerdict([
      outcome('held', passed, passed),
      outcome('fixed', { status: 'anchor-failed', anchors: [{ index: 0, kind: 'present' }] }, passed),
      outcome('broke', passed, { status: 'anchor-failed', anchors: [{ index: 0, kind: 'present' }] }),
    ])
    expect(v).toMatchObject({ name: 'ui-replay', status: 'fail' })
    expect(v.detail).toMatch(/broke: passed on base, anchor 0 \(present\) failed on head/)
  })

  it('passes when nothing regressed', () => {
    expect(uiReplayVerdict([outcome('held', passed, passed)])).toMatchObject({ status: 'pass' })
  })

  it('is unknown with a reason and side, the first in order, and never a pass', () => {
    const changed = uiReplayVerdict([outcome('stale', { status: 'step-missing', step: 2 }, { status: 'step-missing', step: 2 }), outcome('reexpected', passed, passed, true)])
    expect(changed).toMatchObject({ status: 'unknown', reason: 'expectation-changed' })
    expect(uiReplayVerdict([outcome('stale', { status: 'step-missing', step: 2 }, { status: 'step-missing', step: 2 })])).toMatchObject({ status: 'unknown', reason: 'recording-stale' })
    expect(uiReplayVerdict([outcome('base-fails', { status: 'anchor-failed', anchors: [{ index: 0, kind: 'absent' }] }, { status: 'anchor-failed', anchors: [{ index: 0, kind: 'absent' }] })])).toMatchObject({ status: 'unknown', reason: 'failing-on-base' })
    expect(uiReplayVerdict([outcome('native', { status: 'not-run', reason: 'platform-unavailable' }, { status: 'not-run', reason: 'platform-unavailable' })])).toMatchObject({ status: 'unknown', reason: 'platform-unavailable' })
    expect(uiReplayVerdict([outcome('noboot', passed, { status: 'not-run', reason: 'build-failed' })])).toMatchObject({ status: 'unknown', reason: 'build-failed' })
    expect(GATE_UNKNOWN_REASON_SIDE['expectation-changed']).toBe('repo')
    expect(GATE_UNKNOWN_REASON_SIDE['recording-stale']).toBe('repo')
    expect(GATE_UNKNOWN_REASON_SIDE['platform-unavailable']).toBe('neat')
  })

  it('a regression still fails when another flow is unknown', () => {
    const v = uiReplayVerdict([outcome('reexpected', passed, passed, true), outcome('broke', passed, { status: 'step-missing', step: 1 })])
    expect(v.status).toBe('fail')
  })

  it("gives a not-run reason it doesn't know NEAT's sandbox-unavailable, never no reason", () => {
    expect(notRunReason('docker went away')).toBe('sandbox-unavailable')
    expect(notRunReason('repo-timeout')).toBe('repo-timeout')
  })
})
