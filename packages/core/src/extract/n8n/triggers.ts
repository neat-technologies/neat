import type { N8nStep, ScheduleRule, StepTrigger, StepTriggerKind } from '@neat.is/types'

// What starts a workflow at a trigger step (ADR-293 decision 12, static-extraction.md
// "n8n workflow extraction", "Trigger kinds" and "Schedule rules"). Pure: the producer
// sets the result on the step. Nothing here mints a node or an edge.
//
// The kind comes from the step's type through closed tables, never from its name or
// parameters. The current types were read from n8n-nodes-base and
// @n8n/n8n-nodes-langchain 3.4.4; the legacy `cron`, `interval` and `manualChatTrigger`
// from their 1.x releases (n8n-nodes-base 1.121.68, @n8n/n8n-nodes-langchain 1.122.73).

const BASE = 'n8n-nodes-base.'
const LANGCHAIN = '@n8n/n8n-nodes-langchain.'

const SCHEDULE_TRIGGER = `${BASE}scheduleTrigger`
const LEGACY_CRON = `${BASE}cron`
const LEGACY_INTERVAL = `${BASE}interval`

/** The trigger types whose kind isn't `app`, and the two `app` types the suffix rule misses. Closed. */
export const N8N_TRIGGER_KINDS: Readonly<Record<string, StepTriggerKind>> = {
  [`${BASE}webhook`]: 'webhook',
  [SCHEDULE_TRIGGER]: 'schedule',
  [LEGACY_CRON]: 'schedule',
  [LEGACY_INTERVAL]: 'schedule',
  [`${BASE}manualTrigger`]: 'manual',
  [`${LANGCHAIN}chatTrigger`]: 'chat',
  [`${LANGCHAIN}manualChatTrigger`]: 'chat',
  [`${BASE}formTrigger`]: 'form',
  [`${BASE}errorTrigger`]: 'error',
  [`${BASE}executeWorkflowTrigger`]: 'sub-workflow',
  // A trigger by n8n's own group, though its name doesn't end in Trigger: it polls a mailbox.
  [`${BASE}emailReadImap`]: 'app',
  [`${LANGCHAIN}microsoftAgent365Trigger`]: 'app',
}

/**
 * n8n's own triggers, which fire on the instance's events, an evaluation run, an agent's
 * approval request or a test harness. None of the kinds fits, so they record no trigger.
 */
export const N8N_INTERNAL_TRIGGERS: ReadonlySet<string> = new Set(
  ['n8nTrigger', 'workflowTrigger', 'evaluationTrigger', 'agentDecisionTrigger', 'simulateTrigger', 'e2eTestPollingTrigger'].map(
    (t) => `${BASE}${t}`,
  ),
)

// Any other base type named `<something>Trigger` is something outside n8n pushing or
// being polled: a vendor, a queue, a database, a feed, a local folder.
const APP_TRIGGER = /^n8n-nodes-base\.[A-Za-z0-9]+Trigger$/

/** The kind of trigger a step type is, or null when it isn't one the tables name. */
export function triggerKind(type: string): StepTriggerKind | null {
  const kind = N8N_TRIGGER_KINDS[type]
  if (kind) return kind
  if (N8N_INTERNAL_TRIGGERS.has(type)) return null
  return APP_TRIGGER.test(type) ? 'app' : null
}

/** What a step records as `trigger`, or undefined for a step that isn't a trigger. */
export function triggerOf(step: N8nStep): StepTrigger | undefined {
  const kind = triggerKind(step.type)
  if (kind === null) return undefined
  if (kind !== 'schedule') return { kind }
  const rules = scheduleRules(step)
  return 'unknown' in rules ? { kind, unknown: rules.unknown } : { kind, rules: rules.rules }
}

type Unknown = 'expression' | 'shape' | 'version'
type Rules = { rules: ScheduleRule[] } | { unknown: Unknown }

// Thrown inside a read to give up on the whole schedule; never escapes this module.
class Unreadable {
  constructor(readonly reason: Unknown) {}
}

function scheduleRules(step: N8nStep): Rules {
  try {
    if (step.type === SCHEDULE_TRIGGER) return { rules: scheduleTriggerRules(step) }
    if (step.type === LEGACY_CRON) return { rules: legacyCronRules(step) }
    return { rules: legacyIntervalRules(step) }
  } catch (err) {
    if (err instanceof Unreadable) return { unknown: err.reason }
    throw err
  }
}

// ── scheduleTrigger, typeVersion 1 to 1.4 (ScheduleTrigger.node.js, 3.4.4) ──

const SCHEDULE_VERSIONS: ReadonlySet<number> = new Set([1, 1.1, 1.2, 1.3, 1.4])

type Field = ScheduleRule['field']
// Each field's interval parameter and default, and the `triggerAt*` values the node
// shows for it (its displayOptions). Absent ones take the defaults below, which is what
// n8n fills in when it loads a workflow (Workflow's constructor, getNodeParameters).
const FIELDS: Readonly<Record<Field, { interval?: [string, number]; at: readonly AtKey[] }>> = {
  seconds: { interval: ['secondsInterval', 30], at: [] },
  minutes: { interval: ['minutesInterval', 5], at: [] },
  hours: { interval: ['hoursInterval', 1], at: ['triggerAtMinute'] },
  days: { interval: ['daysInterval', 1], at: ['triggerAtHour', 'triggerAtMinute'] },
  weeks: { interval: ['weeksInterval', 1], at: ['triggerAtDay', 'triggerAtHour', 'triggerAtMinute'] },
  months: { interval: ['monthsInterval', 1], at: ['triggerAtDayOfMonth', 'triggerAtHour', 'triggerAtMinute'] },
  cronExpression: { at: [] },
}
type AtKey = 'triggerAtDay' | 'triggerAtDayOfMonth' | 'triggerAtHour' | 'triggerAtMinute'
const AT_DEFAULTS: Readonly<Record<AtKey, number | number[]>> = {
  triggerAtDay: [0],
  triggerAtDayOfMonth: 1,
  triggerAtHour: 0,
  triggerAtMinute: 0,
}

function scheduleTriggerRules(step: N8nStep): ScheduleRule[] {
  if (!SCHEDULE_VERSIONS.has(step.typeVersion)) throw new Unreadable('version')
  const raw = step.parameters?.rule
  // The parameter's own default: one rule, every day.
  if (raw === undefined) return [scheduleEntry({})]
  const rule = record(raw)
  const intervals = rule.interval
  // A rule with no list runs as one default entry (`interval = [{}]` in the node's trigger()).
  if (intervals === undefined) return [scheduleEntry({})]
  if (!Array.isArray(intervals)) throw new Unreadable(shapeOf(intervals))
  return intervals.map((entry) => scheduleEntry(record(entry)))
}

function scheduleEntry(entry: Record<string, unknown>): ScheduleRule {
  const fieldValue = entry.field === undefined ? 'days' : entry.field
  if (typeof fieldValue !== 'string' || !Object.hasOwn(FIELDS, fieldValue)) throw new Unreadable(shapeOf(fieldValue))
  const field = fieldValue as Field
  if (field === 'cronExpression') {
    return { field, expression: cronExpression(entry.expression === undefined ? '' : entry.expression) }
  }
  const spec = FIELDS[field]
  const out: ScheduleRule = { field }
  if (spec.interval) out.interval = num(entry[spec.interval[0]], spec.interval[1])
  for (const key of spec.at) {
    if (key === 'triggerAtDay') out.triggerAtDay = weekdays(entry.triggerAtDay)
    else out[key] = num(entry[key], AT_DEFAULTS[key] as number)
  }
  return out
}

function weekdays(value: unknown): number[] {
  if (value === undefined) return [...(AT_DEFAULTS.triggerAtDay as number[])]
  if (!Array.isArray(value)) throw new Unreadable(shapeOf(value))
  return value.map((day) => {
    if (!Number.isInteger(day) || (day as number) < 0 || (day as number) > 6) throw new Unreadable(shapeOf(day))
    return day as number
  })
}

// ── Legacy cron (Cron.node.js and n8n-workflow's cronNodeOptions, 1.x) ──

const CRON_MODES = ['everyMinute', 'everyHour', 'everyDay', 'everyWeek', 'everyMonth', 'everyX', 'custom'] as const
type CronMode = (typeof CRON_MODES)[number]
const LEGACY_UNITS = { minutes: 'minutes', hours: 'hours' } as const

function legacyCronRules(step: N8nStep): ScheduleRule[] {
  if (step.typeVersion !== 1) throw new Unreadable('version')
  const raw = step.parameters?.triggerTimes
  // The parameter's default is no times at all, so the node never fires.
  if (raw === undefined) return []
  const items = record(raw).item
  if (items === undefined) return []
  if (!Array.isArray(items)) throw new Unreadable(shapeOf(items))
  return items.map((item) => legacyCronEntry(record(item)))
}

function legacyCronEntry(item: Record<string, unknown>): ScheduleRule {
  const modeValue = item.mode === undefined ? 'everyDay' : item.mode
  if (typeof modeValue !== 'string' || !(CRON_MODES as readonly string[]).includes(modeValue)) {
    throw new Unreadable(shapeOf(modeValue))
  }
  const mode = modeValue as CronMode
  const hour = (): number => num(item.hour, 14)
  const minute = (): number => num(item.minute, 0)
  switch (mode) {
    case 'everyMinute':
      return { field: 'minutes', interval: 1 }
    case 'everyHour':
      return { field: 'hours', interval: 1, triggerAtMinute: minute() }
    case 'everyDay':
      return { field: 'days', interval: 1, triggerAtHour: hour(), triggerAtMinute: minute() }
    case 'everyWeek': {
      const weekday = item.weekday === undefined ? '1' : item.weekday
      if (typeof weekday !== 'string' || !/^[0-6]$/.test(weekday)) throw new Unreadable(shapeOf(weekday))
      return { field: 'weeks', interval: 1, triggerAtDay: [Number(weekday)], triggerAtHour: hour(), triggerAtMinute: minute() }
    }
    case 'everyMonth':
      return { field: 'months', interval: 1, triggerAtDayOfMonth: num(item.dayOfMonth, 1), triggerAtHour: hour(), triggerAtMinute: minute() }
    case 'everyX': {
      const unit = item.unit === undefined ? 'hours' : item.unit
      if (typeof unit !== 'string' || !Object.hasOwn(LEGACY_UNITS, unit)) throw new Unreadable(shapeOf(unit))
      return { field: LEGACY_UNITS[unit as keyof typeof LEGACY_UNITS], interval: num(item.value, 2) }
    }
    case 'custom':
      return { field: 'cronExpression', expression: cronExpression(item.cronExpression === undefined ? '* * * * * *' : item.cronExpression) }
  }
}

// ── Legacy interval (Interval.node.js, 1.x) ──

const INTERVAL_UNITS = { seconds: 'seconds', minutes: 'minutes', hours: 'hours' } as const

function legacyIntervalRules(step: N8nStep): ScheduleRule[] {
  if (step.typeVersion !== 1) throw new Unreadable('version')
  const unit = step.parameters?.unit === undefined ? 'seconds' : step.parameters.unit
  if (typeof unit !== 'string' || !Object.hasOwn(INTERVAL_UNITS, unit)) throw new Unreadable(shapeOf(unit))
  return [{ field: INTERVAL_UNITS[unit as keyof typeof INTERVAL_UNITS], interval: num(step.parameters?.interval, 1) }]
}

// ── Values ──

// n8n marks an expression with a leading `=`. Any other value of the wrong type is a shape
// the tables don't read.
function shapeOf(value: unknown): Unknown {
  return typeof value === 'string' && value.startsWith('=') ? 'expression' : 'shape'
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Unreadable(shapeOf(value))
  return value as Record<string, unknown>
}

function num(value: unknown, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Unreadable(shapeOf(value))
  return value
}

// Five or six space-separated fields of digits, `* / , - ? L W #` and three-letter month or
// day names. Anything else (free text, a pasted value) is a shape, never recorded.
const CRON_ATOM = '(?:\\d+|[*/,?#LW-]|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC|SUN|MON|TUE|WED|THU|FRI|SAT)'
const CRON = new RegExp(`^${CRON_ATOM}+(?: +${CRON_ATOM}+){4,5}$`, 'i')

function cronExpression(value: unknown): string {
  if (typeof value !== 'string') throw new Unreadable(shapeOf(value))
  if (value.startsWith('=')) throw new Unreadable('expression')
  const trimmed = value.trim()
  if (trimmed.length > 120 || !CRON.test(trimmed)) throw new Unreadable('shape')
  return trimmed
}
