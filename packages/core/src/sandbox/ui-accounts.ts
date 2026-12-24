import type { UiFlowRecording } from '@neat.is/types'
import { sameAnchors, type UiReplayPlan } from './ui-flows.js'

// Whose accounts a recorded UI flow signs in with (recon-ui-flows.md §4c, neat#2334): what counts
// as a standing login typed from the recording, and whether the seed hook handed one out twice.
// Fixed rules and no model. Nothing here puts a value in an answer.

// Labels and input names are compared lowercased, with `_` and `-` read as spaces.
const words = (s: string): string => s.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim()

// Password words match anywhere, so `newpassword2` counts. The short ones need a word's edges, so
// `tokenise` and `opted` don't.
const SECRET_ANYWHERE = /password|passwd|passcode|pass code|passphrase|pass phrase|contraseña|mot de passe|passwort|kennwort|senha|palavra passe|wachtwoord/
const SECRET_WORD = /(?:^|[^a-z])(?:pwd|secret|token|api ?key|access key|otp|one time (?:pass)?code|verification code|security code)s?\d*(?:[^a-z]|$)/
const SECRET_WHOLE = /^(?:pin|pass)\d*$/
const IDENTITY_WORD = /(?:^|[^a-z])(?:e ?mail|user ?name|user ?id|log ?in|phone|mobile)s?\d*(?:[^a-z]|$)/
const IDENTITY_WHOLE = /^user\d*$/
const SIGN_IN = /(?:^|[^a-z])(?:sign ?in|log ?in|log ?on)(?:[^a-z]|$)/

const isSecret = (s: string): boolean => SECRET_ANYWHERE.test(s) || SECRET_WORD.test(s) || SECRET_WHOLE.test(s)
const isIdentity = (s: string): boolean => IDENTITY_WORD.test(s) || IDENTITY_WHOLE.test(s)

/**
 * Why a recording types a standing login (recon-ui-flows.md §4c), naming the step, or null when it
 * doesn't. Errs towards refusing.
 */
export function standingLogin(r: UiFlowRecording): string | null {
  const entries: { step: number; names: string[]; literal: boolean }[] = []
  let signsIn = SIGN_IN.test(words(r.start))
  // A `type` step has no label of its own: it types into what was last pressed or filled.
  let last = ''
  r.steps.forEach((s, i) => {
    if (s.op === 'press' || s.op === 'fill') last = words(s.label)
    if (s.op === 'press' && SIGN_IN.test(last)) signsIn = true
    if (s.op === 'fill' || s.op === 'type') entries.push({ step: i + 1, names: [last, words(s.input)], literal: !r.accounts.includes(s.input) })
  })
  if (entries.some((e) => e.names.some(isSecret))) signsIn = true
  const found = entries.find((e) => e.literal && (e.names.some(isSecret) || (signsIn && e.names.some(isIdentity))))
  return found ? `step ${found.step} types a login kept in the recording; name it in accounts, and the seed hook makes one for each run` : null
}

/** The plan with head's recording on both sides, when only base's types a standing login and the expectation is unchanged. */
export function withoutBaseStandingLogin(p: UiReplayPlan): UiReplayPlan {
  return standingLogin(p.base) !== null && standingLogin(p.head) === null && sameAnchors(p.base, p.head) ? { ...p, base: p.head } : p
}

/** The accounts one run has handed out. They stay in this process, and only flow names come back. */
export class IssuedAccounts {
  private readonly seen = new Map<string, string>()
  /** Flows that were given accounts another replay of this run also had. */
  readonly repeated = new Set<string>()

  /** Record what `flow` was given. False when another replay already had every value of it. */
  take(flow: string, accounts: Record<string, string>): boolean {
    const key = JSON.stringify(Object.entries(accounts).sort(([a], [b]) => (a < b ? -1 : 1)))
    const first = this.seen.get(key)
    if (first === undefined) {
      this.seen.set(key, flow)
      return true
    }
    this.repeated.add(first).add(flow)
    return false
  }
}
