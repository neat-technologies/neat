import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resetGraph, getGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { stepQualname } from '../src/extract/n8n/index.js'
import { triggerKind, triggerOf } from '../src/extract/n8n/triggers.js'
import { retireEdgesByFile } from '../src/extract/retire.js'
import { classifyChange, runExtractPhases } from '../src/watch.js'
import type { GraphEdge, N8nStep, StepTrigger, SymbolNode } from '@neat.is/types'
import { EdgeType, N8nStepSchema, SymbolNodeSchema, routeId, symbolId } from '@neat.is/types'

// Trigger kinds and schedule rules on n8n trigger steps (ADR-293 decision 12,
// static-extraction.md "n8n workflow extraction"). Every fixture is written for this
// test, modelled on the shape of real exports; nothing is copied from a template
// collection.

// Each step goes through the export parse schema first, as the producer's do, so a
// parameter the schema drops never reaches the reader.
const step = (type: string, parameters: Record<string, unknown> = {}, typeVersion = 1): N8nStep =>
  N8nStepSchema.parse({ name: 'S', type, typeVersion, parameters })
const schedule = (parameters: Record<string, unknown>, typeVersion = 1.2): StepTrigger | undefined =>
  triggerOf(step('n8n-nodes-base.scheduleTrigger', parameters, typeVersion))
const rules = (...interval: unknown[]): StepTrigger | undefined => schedule({ rule: { interval } })
const cron = (item: unknown[], typeVersion = 1): StepTrigger | undefined =>
  triggerOf(step('n8n-nodes-base.cron', { triggerTimes: { item } }, typeVersion))

describe('triggerKind', () => {
  it('reads each kind from the closed table', () => {
    const table: Array<[string, string]> = [
      ['n8n-nodes-base.webhook', 'webhook'],
      ['n8n-nodes-base.scheduleTrigger', 'schedule'],
      ['n8n-nodes-base.cron', 'schedule'],
      ['n8n-nodes-base.interval', 'schedule'],
      ['n8n-nodes-base.manualTrigger', 'manual'],
      ['@n8n/n8n-nodes-langchain.chatTrigger', 'chat'],
      ['@n8n/n8n-nodes-langchain.manualChatTrigger', 'chat'],
      ['n8n-nodes-base.formTrigger', 'form'],
      ['n8n-nodes-base.errorTrigger', 'error'],
      ['n8n-nodes-base.executeWorkflowTrigger', 'sub-workflow'],
      ['n8n-nodes-base.emailReadImap', 'app'],
      ['@n8n/n8n-nodes-langchain.microsoftAgent365Trigger', 'app'],
    ]
    for (const [type, kind] of table) expect(triggerKind(type), type).toBe(kind)
  })

  it('makes any other n8n-nodes-base trigger an app trigger', () => {
    for (const type of [
      'n8n-nodes-base.gmailTrigger',
      'n8n-nodes-base.telegramTrigger',
      'n8n-nodes-base.googleSheetsTrigger',
      'n8n-nodes-base.hubspotTrigger',
      'n8n-nodes-base.localFileTrigger',
      'n8n-nodes-base.rssFeedReadTrigger',
      'n8n-nodes-base.kafkaTrigger',
    ]) {
      expect(triggerKind(type), type).toBe('app')
    }
  })

  it('gives no kind to steps that are not triggers, n8n internal triggers, or triggers from another package', () => {
    for (const type of [
      'n8n-nodes-base.httpRequest',
      'n8n-nodes-base.code',
      'n8n-nodes-base.respondToWebhook',
      'n8n-nodes-base.start',
      'n8n-nodes-base.form',
      'n8n-nodes-base.Trigger',
      'n8n-nodes-base.n8nTrigger',
      'n8n-nodes-base.workflowTrigger',
      'n8n-nodes-base.evaluationTrigger',
      'n8n-nodes-base.agentDecisionTrigger',
      'n8n-nodes-base.simulateTrigger',
      'n8n-nodes-base.e2eTestPollingTrigger',
      '@n8n/n8n-nodes-langchain.mcpTrigger',
      '@n8n/n8n-nodes-langchain.agent',
      'n8n-nodes-acme.acmeTrigger',
      '@acme/n8n-nodes-tools.ticketTrigger',
      'n8n-nodes-base.gmailTrigger.v2',
    ]) {
      expect(triggerKind(type), type).toBeNull()
      expect(triggerOf(step(type)), type).toBeUndefined()
    }
  })
})

describe('triggerOf: kinds with nothing else', () => {
  it('records only the kind for webhook, manual, chat, form, error, sub-workflow and app triggers', () => {
    expect(triggerOf(step('n8n-nodes-base.webhook', { path: 'orders', httpMethod: 'POST' }, 2))).toEqual({ kind: 'webhook' })
    expect(triggerOf(step('n8n-nodes-base.manualTrigger'))).toEqual({ kind: 'manual' })
    expect(
      triggerOf(step('@n8n/n8n-nodes-langchain.chatTrigger', { public: true, initialMessages: 'Hi there', options: { title: 'Help' } }, 1.1)),
    ).toEqual({ kind: 'chat' })
    expect(
      triggerOf(step('n8n-nodes-base.formTrigger', { path: 'signup', formTitle: 'Sign up', formFields: { values: [{ fieldLabel: 'Email' }] } }, 2.2)),
    ).toEqual({ kind: 'form' })
    expect(triggerOf(step('n8n-nodes-base.errorTrigger'))).toEqual({ kind: 'error' })
    expect(
      triggerOf(step('n8n-nodes-base.executeWorkflowTrigger', { inputSource: 'jsonExample', jsonExample: '{"a":1}' }, 1.1)),
    ).toEqual({ kind: 'sub-workflow' })
    expect(triggerOf(step('n8n-nodes-base.telegramTrigger', { updates: ['message'] }, 1.1))).toEqual({ kind: 'app' })
  })
})

describe('triggerOf: scheduleTrigger rules', () => {
  it('reads each interval field with its own interval value', () => {
    expect(rules({ field: 'seconds', secondsInterval: 10 })).toEqual({ kind: 'schedule', rules: [{ field: 'seconds', interval: 10 }] })
    expect(rules({ field: 'minutes', minutesInterval: 15 })).toEqual({ kind: 'schedule', rules: [{ field: 'minutes', interval: 15 }] })
    expect(rules({ field: 'hours', hoursInterval: 2, triggerAtMinute: 30 })).toEqual({
      kind: 'schedule',
      rules: [{ field: 'hours', interval: 2, triggerAtMinute: 30 }],
    })
    expect(rules({ field: 'days', daysInterval: 3, triggerAtHour: 9, triggerAtMinute: 45 })).toEqual({
      kind: 'schedule',
      rules: [{ field: 'days', interval: 3, triggerAtHour: 9, triggerAtMinute: 45 }],
    })
    expect(rules({ field: 'weeks', weeksInterval: 2, triggerAtDay: [1, 5], triggerAtHour: 8, triggerAtMinute: 15 })).toEqual({
      kind: 'schedule',
      rules: [{ field: 'weeks', interval: 2, triggerAtDay: [1, 5], triggerAtHour: 8, triggerAtMinute: 15 }],
    })
    expect(rules({ field: 'months', monthsInterval: 3, triggerAtDayOfMonth: 15, triggerAtHour: 6, triggerAtMinute: 5 })).toEqual({
      kind: 'schedule',
      rules: [{ field: 'months', interval: 3, triggerAtDayOfMonth: 15, triggerAtHour: 6, triggerAtMinute: 5 }],
    })
  })

  it('reads a cron expression of five or six fields', () => {
    expect(rules({ field: 'cronExpression', expression: '0 */15 9-17 * * MON-FRI' })).toEqual({
      kind: 'schedule',
      rules: [{ field: 'cronExpression', expression: '0 */15 9-17 * * MON-FRI' }],
    })
    expect(rules({ field: 'cronExpression', expression: ' 30 6 1,15 jan,jul ? ' })).toEqual({
      kind: 'schedule',
      rules: [{ field: 'cronExpression', expression: '30 6 1,15 jan,jul ?' }],
    })
  })

  it("fills a value the export leaves out with the node's default, as n8n does on load", () => {
    expect(rules({ triggerAtHour: 9 })).toEqual({ kind: 'schedule', rules: [{ field: 'days', interval: 1, triggerAtHour: 9, triggerAtMinute: 0 }] })
    expect(rules({})).toEqual({ kind: 'schedule', rules: [{ field: 'days', interval: 1, triggerAtHour: 0, triggerAtMinute: 0 }] })
    expect(rules({ field: 'seconds' }, { field: 'minutes' }, { field: 'hours' })).toEqual({
      kind: 'schedule',
      rules: [
        { field: 'seconds', interval: 30 },
        { field: 'minutes', interval: 5 },
        { field: 'hours', interval: 1, triggerAtMinute: 0 },
      ],
    })
    expect(rules({ field: 'weeks' }, { field: 'months' })).toEqual({
      kind: 'schedule',
      rules: [
        { field: 'weeks', interval: 1, triggerAtDay: [0], triggerAtHour: 0, triggerAtMinute: 0 },
        { field: 'months', interval: 1, triggerAtDayOfMonth: 1, triggerAtHour: 0, triggerAtMinute: 0 },
      ],
    })
    // No rule at all is the parameter's default, one daily entry; a rule with no list runs one too.
    expect(schedule({})).toEqual({ kind: 'schedule', rules: [{ field: 'days', interval: 1, triggerAtHour: 0, triggerAtMinute: 0 }] })
    expect(schedule({ rule: {} })).toEqual({ kind: 'schedule', rules: [{ field: 'days', interval: 1, triggerAtHour: 0, triggerAtMinute: 0 }] })
    // An empty list is no rules.
    expect(schedule({ rule: { interval: [] } })).toEqual({ kind: 'schedule', rules: [] })
  })

  it("ignores the values n8n doesn't show for the field", () => {
    expect(rules({ field: 'minutes', minutesInterval: 10, hoursInterval: 7, triggerAtHour: 3, expression: '0 0 * * *' })).toEqual({
      kind: 'schedule',
      rules: [{ field: 'minutes', interval: 10 }],
    })
    expect(rules({ field: 'cronExpression', expression: '0 0 * * *', daysInterval: 4 })).toEqual({
      kind: 'schedule',
      rules: [{ field: 'cronExpression', expression: '0 0 * * *' }],
    })
  })

  it('reads every rule of a multi-rule trigger, for every version in the table', () => {
    for (const v of [1, 1.1, 1.2, 1.3, 1.4]) {
      expect(schedule({ rule: { interval: [{ field: 'minutes', minutesInterval: 10 }, { field: 'cronExpression', expression: '0 9 * * 1' }] } }, v)).toEqual({
        kind: 'schedule',
        rules: [
          { field: 'minutes', interval: 10 },
          { field: 'cronExpression', expression: '0 9 * * 1' },
        ],
      })
    }
  })

  it('gives an expression no rule, only the reason, anywhere the rule is read', () => {
    const secret = 'sk-live-sched-77aa'
    for (const t of [
      schedule({ rule: `={{ { interval: [{ field: '${secret}' }] } }}` }),
      schedule({ rule: { interval: `={{ $json.${secret} }}` } }),
      rules({ field: `={{ '${secret}' }}` }),
      rules({ field: 'minutes', minutesInterval: `={{ $env.${secret} }}` }),
      rules({ field: 'hours', hoursInterval: 2, triggerAtMinute: '={{ $json.minute }}' }),
      rules({ field: 'weeks', triggerAtDay: '={{ [1, 2] }}' }),
      rules({ field: 'weeks', triggerAtDay: [1, '={{ 2 }}'] }),
      rules({ field: 'cronExpression', expression: `={{ $vars.${secret} }}` }),
      rules({ field: 'minutes' }, { field: 'cronExpression', expression: '={{ $json.cron }}' }),
    ]) {
      expect(t).toEqual({ kind: 'schedule', unknown: 'expression' })
      expect(JSON.stringify(t)).not.toContain(secret)
    }
  })

  it('gives an unexpected shape no rule, only the reason', () => {
    for (const t of [
      schedule({ rule: 7 }),
      schedule({ rule: [{ field: 'days' }] }),
      schedule({ rule: { interval: { field: 'days' } } }),
      rules('days'),
      rules(null),
      rules({ field: 'fortnights' }),
      rules({ field: 'toString' }),
      rules({ field: 3 }),
      rules({ field: 'minutes', minutesInterval: '5' }),
      rules({ field: 'days', triggerAtHour: '9am' }),
      rules({ field: 'weeks', triggerAtDay: [7] }),
      rules({ field: 'weeks', triggerAtDay: ['monday'] }),
      rules({ field: 'weeks', triggerAtDay: 1 }),
      rules({ field: 'cronExpression' }),
      rules({ field: 'cronExpression', expression: 'every day at noon please' }),
      rules({ field: 'cronExpression', expression: '0 12 * *' }),
      rules({ field: 'cronExpression', expression: '0 0 12 * * * 2026 1' }),
      rules({ field: 'cronExpression', expression: 'sk-live 1 2 3 4' }),
      rules({ field: 'cronExpression', expression: 42 }),
    ]) {
      expect(t).toEqual({ kind: 'schedule', unknown: 'shape' })
    }
  })

  it('gives a typeVersion outside the table no rule', () => {
    expect(schedule({ rule: { interval: [{ field: 'minutes' }] } }, 1.5)).toEqual({ kind: 'schedule', unknown: 'version' })
    expect(schedule({ rule: { interval: [{ field: 'minutes' }] } }, 2)).toEqual({ kind: 'schedule', unknown: 'version' })
  })
})

describe('triggerOf: legacy cron and interval', () => {
  it('maps each cron mode onto the schedule rule shape', () => {
    expect(cron([{ mode: 'everyMinute' }])).toEqual({ kind: 'schedule', rules: [{ field: 'minutes', interval: 1 }] })
    expect(cron([{ mode: 'everyHour', minute: 5 }])).toEqual({ kind: 'schedule', rules: [{ field: 'hours', interval: 1, triggerAtMinute: 5 }] })
    expect(cron([{ mode: 'everyDay', hour: 9, minute: 30 }])).toEqual({
      kind: 'schedule',
      rules: [{ field: 'days', interval: 1, triggerAtHour: 9, triggerAtMinute: 30 }],
    })
    expect(cron([{ mode: 'everyWeek', weekday: '3', hour: 7 }])).toEqual({
      kind: 'schedule',
      rules: [{ field: 'weeks', interval: 1, triggerAtDay: [3], triggerAtHour: 7, triggerAtMinute: 0 }],
    })
    expect(cron([{ mode: 'everyMonth', dayOfMonth: 15, hour: 4, minute: 20 }])).toEqual({
      kind: 'schedule',
      rules: [{ field: 'months', interval: 1, triggerAtDayOfMonth: 15, triggerAtHour: 4, triggerAtMinute: 20 }],
    })
    expect(cron([{ mode: 'everyX', value: 10, unit: 'minutes' }])).toEqual({ kind: 'schedule', rules: [{ field: 'minutes', interval: 10 }] })
    expect(cron([{ mode: 'everyX', value: 3, unit: 'hours' }])).toEqual({ kind: 'schedule', rules: [{ field: 'hours', interval: 3 }] })
    expect(cron([{ mode: 'custom', cronExpression: '0 0 12 * * *' }])).toEqual({
      kind: 'schedule',
      rules: [{ field: 'cronExpression', expression: '0 0 12 * * *' }],
    })
  })

  it("fills omitted cron values with the node's defaults", () => {
    expect(cron([{}])).toEqual({ kind: 'schedule', rules: [{ field: 'days', interval: 1, triggerAtHour: 14, triggerAtMinute: 0 }] })
    expect(cron([{ hour: 9 }])).toEqual({ kind: 'schedule', rules: [{ field: 'days', interval: 1, triggerAtHour: 9, triggerAtMinute: 0 }] })
    expect(cron([{ mode: 'everyWeek' }])).toEqual({
      kind: 'schedule',
      rules: [{ field: 'weeks', interval: 1, triggerAtDay: [1], triggerAtHour: 14, triggerAtMinute: 0 }],
    })
    expect(cron([{ mode: 'everyMonth' }])).toEqual({
      kind: 'schedule',
      rules: [{ field: 'months', interval: 1, triggerAtDayOfMonth: 1, triggerAtHour: 14, triggerAtMinute: 0 }],
    })
    expect(cron([{ mode: 'everyX' }])).toEqual({ kind: 'schedule', rules: [{ field: 'hours', interval: 2 }] })
    expect(cron([{ mode: 'custom' }])).toEqual({ kind: 'schedule', rules: [{ field: 'cronExpression', expression: '* * * * * *' }] })
    // No times is a cron that never fires.
    expect(triggerOf(step('n8n-nodes-base.cron'))).toEqual({ kind: 'schedule', rules: [] })
    expect(triggerOf(step('n8n-nodes-base.cron', { triggerTimes: {} }))).toEqual({ kind: 'schedule', rules: [] })
    expect(cron([{ mode: 'everyMinute' }, { mode: 'everyDay', hour: 22 }])).toEqual({
      kind: 'schedule',
      rules: [
        { field: 'minutes', interval: 1 },
        { field: 'days', interval: 1, triggerAtHour: 22, triggerAtMinute: 0 },
      ],
    })
  })

  it('gives an unreadable cron no rule, only the reason', () => {
    expect(cron([{ mode: 'everyFortnight' }])).toEqual({ kind: 'schedule', unknown: 'shape' })
    expect(cron([{ mode: 'everyWeek', weekday: '7' }])).toEqual({ kind: 'schedule', unknown: 'shape' })
    expect(cron([{ mode: 'everyWeek', weekday: 3 }])).toEqual({ kind: 'schedule', unknown: 'shape' })
    expect(cron([{ mode: 'everyX', unit: 'days' }])).toEqual({ kind: 'schedule', unknown: 'shape' })
    expect(cron([{ mode: 'custom', cronExpression: 'when the moon is full' }])).toEqual({ kind: 'schedule', unknown: 'shape' })
    const started = performance.now()
    expect(cron([{ mode: 'custom', cronExpression: '1'.repeat(100) }])).toEqual({ kind: 'schedule', unknown: 'shape' })
    expect(performance.now() - started).toBeLessThan(1000)
    expect(triggerOf(step('n8n-nodes-base.cron', { triggerTimes: { item: { mode: 'everyDay' } } }))).toEqual({ kind: 'schedule', unknown: 'shape' })
    expect(cron([{ mode: 'everyDay', hour: '={{ $json.hour }}' }])).toEqual({ kind: 'schedule', unknown: 'expression' })
    expect(cron([{ mode: '={{ $json.mode }}' }])).toEqual({ kind: 'schedule', unknown: 'expression' })
    expect(cron([{ mode: 'everyMinute' }], 2)).toEqual({ kind: 'schedule', unknown: 'version' })
  })

  it('reads a legacy interval as one rule', () => {
    const interval = (p: Record<string, unknown>, v = 1): StepTrigger | undefined => triggerOf(step('n8n-nodes-base.interval', p, v))
    expect(interval({ interval: 30, unit: 'minutes' })).toEqual({ kind: 'schedule', rules: [{ field: 'minutes', interval: 30 }] })
    expect(interval({ interval: 2, unit: 'hours' })).toEqual({ kind: 'schedule', rules: [{ field: 'hours', interval: 2 }] })
    expect(interval({})).toEqual({ kind: 'schedule', rules: [{ field: 'seconds', interval: 1 }] })
    expect(interval({ interval: 5, unit: 'days' })).toEqual({ kind: 'schedule', unknown: 'shape' })
    expect(interval({ interval: '={{ $env.EVERY }}' })).toEqual({ kind: 'schedule', unknown: 'expression' })
    expect(interval({ interval: 5 }, 1.1)).toEqual({ kind: 'schedule', unknown: 'version' })
  })

  it('reads schedule parameters only on schedule types', () => {
    // A Wait step names `unit` and `amount`; an HTTP step can carry anything. Neither is a trigger.
    expect(triggerOf(step('n8n-nodes-base.wait', { unit: 'minutes', amount: 5 }))).toBeUndefined()
    expect(triggerOf(step('n8n-nodes-base.httpRequest', { rule: { interval: [{ field: 'minutes' }] } }))).toBeUndefined()
  })
})

// ── Extraction ──

const SECRET_FORM_PATH = 'intake-7f3c9d2b-private'
const SECRET_FORM_TOP_PATH = 'form-path-top-4c1d88e0'
const SECRET_FORM_LABEL = 'Partner code (pc_live_51aa90ce)'
const SECRET_FORM_OPTION = 'tier-secret-option-0042'
const SECRET_CHAT_GREETING = 'Welcome, your access key is ak_chat_3e7d1c'
const SECRET_CHAT_ORIGIN = 'https://chat.internal-partner.example'
const SECRET_APP_QUERY = 'from:ceo@partner.example label:payroll'
const SECRET_APP_CHAT = 'chat-id-991827364'
const SECRET_INPUT_EXAMPLE = 'sk-live-subflow-5b6c'
const SECRET_HIDDEN_FIELD = 'hidden-field-secret-8d9e'
const SECRET_CRON_TEXT = 'pw=hunter2-cron'
const SECRET_EXPRESSION = 'expr-secret-a1b2c3'

// One workflow with a trigger of every kind, each carrying parameters outside the
// allowlist that must never reach the graph.
const triggers = {
  id: 'wfTriggers0001',
  name: 'Every way in',
  nodes: [
    {
      name: 'Hook',
      type: 'n8n-nodes-base.webhook',
      typeVersion: 2,
      parameters: { path: 'orders/new', httpMethod: 'POST', options: { rawBody: true } },
    },
    {
      name: 'Every fifteen minutes',
      type: 'n8n-nodes-base.scheduleTrigger',
      typeVersion: 1.2,
      parameters: {
        rule: {
          interval: [
            { field: 'minutes', minutesInterval: 15, expression: SECRET_HIDDEN_FIELD },
            { field: 'cronExpression', expression: '0 30 8 * * 1-5' },
          ],
        },
      },
    },
    {
      name: 'Nightly',
      type: 'n8n-nodes-base.cron',
      typeVersion: 1,
      parameters: { triggerTimes: { item: [{ hour: 2 }] } },
    },
    {
      name: 'Odd cron',
      type: 'n8n-nodes-base.scheduleTrigger',
      typeVersion: 1.2,
      parameters: { rule: { interval: [{ field: 'cronExpression', expression: `0 0 * * * ${SECRET_CRON_TEXT}` }] } },
    },
    {
      name: 'Computed schedule',
      type: 'n8n-nodes-base.scheduleTrigger',
      typeVersion: 1.2,
      parameters: { rule: { interval: [{ field: 'hours', hoursInterval: 1, triggerAtMinute: `={{ $vars['${SECRET_EXPRESSION}'] }}` }] } },
    },
    {
      name: 'Old poll',
      type: 'n8n-nodes-base.interval',
      typeVersion: 1,
      parameters: { interval: 10, unit: 'minutes' },
    },
    { name: 'Run by hand', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, parameters: {} },
    {
      name: 'Chat',
      type: '@n8n/n8n-nodes-langchain.chatTrigger',
      typeVersion: 1.1,
      parameters: {
        public: true,
        initialMessages: SECRET_CHAT_GREETING,
        options: { allowedOrigins: SECRET_CHAT_ORIGIN, title: 'Support' },
      },
    },
    {
      name: 'Sign-up form',
      type: 'n8n-nodes-base.formTrigger',
      typeVersion: 2.2,
      parameters: {
        formTitle: 'Partner sign-up',
        formFields: {
          values: [
            { fieldLabel: SECRET_FORM_LABEL, requiredField: true },
            { fieldLabel: 'Tier', fieldType: 'dropdown', fieldOptions: { values: [{ option: SECRET_FORM_OPTION }] } },
          ],
        },
        options: { path: SECRET_FORM_PATH },
      },
    },
    {
      // Before 2.2 a form's path sat at the top level, where the parse schema keeps a `path`.
      name: 'Older form',
      type: 'n8n-nodes-base.formTrigger',
      typeVersion: 2.1,
      parameters: { path: SECRET_FORM_TOP_PATH, formTitle: 'Old sign-up', formFields: { values: [{ fieldLabel: 'Name' }] } },
    },
    { name: 'On failure', type: 'n8n-nodes-base.errorTrigger', typeVersion: 1, parameters: {} },
    {
      name: 'Called by parent',
      type: 'n8n-nodes-base.executeWorkflowTrigger',
      typeVersion: 1.1,
      parameters: { inputSource: 'jsonExample', jsonExample: `{"token":"${SECRET_INPUT_EXAMPLE}"}` },
    },
    {
      name: 'New mail',
      type: 'n8n-nodes-base.gmailTrigger',
      typeVersion: 1.2,
      parameters: { pollTimes: { item: [{ mode: 'everyMinute' }] }, filters: { q: SECRET_APP_QUERY } },
      credentials: { gmailOAuth2: { id: 'cred-gm-2', name: 'Payroll inbox' } },
    },
    {
      name: 'Telegram in',
      type: 'n8n-nodes-base.telegramTrigger',
      typeVersion: 1.1,
      parameters: { updates: ['message'], additionalFields: { chatIds: SECRET_APP_CHAT } },
    },
    {
      name: 'Community in',
      type: 'n8n-nodes-acme.acmeTrigger',
      typeVersion: 1,
      parameters: { event: 'created' },
    },
    {
      name: 'Instance events',
      type: 'n8n-nodes-base.n8nTrigger',
      typeVersion: 1,
      parameters: { events: ['activate'] },
    },
    {
      name: 'Paused schedule',
      type: 'n8n-nodes-base.scheduleTrigger',
      typeVersion: 1.2,
      disabled: true,
      parameters: { rule: { interval: [{ field: 'days', triggerAtHour: 6 }] } },
    },
    {
      name: 'Shape up',
      type: 'n8n-nodes-base.set',
      typeVersion: 3.4,
      parameters: { assignments: { assignments: [] } },
    },
  ],
  connections: {
    'Every fifteen minutes': { main: [[{ node: 'Shape up', type: 'main', index: 0 }]] },
    'New mail': { main: [[{ node: 'Shape up', type: 'main', index: 0 }]] },
    'Paused schedule': { main: [[{ node: 'Shape up', type: 'main', index: 0 }]] },
  },
  pinData: {},
}

type TriggerFixture = typeof triggers
type FixtureNode = TriggerFixture['nodes'][number]

// The same export after an edit: the schedule moves, the manual trigger becomes a code
// step under the same name, the chat trigger's kind is unchanged, the computed schedule
// turns literal and the fifteen-minute one turns into an expression.
function editedTriggers(): TriggerFixture {
  const nodes = triggers.nodes.map((n): FixtureNode => {
    if (n.name === 'Run by hand') return { name: n.name, type: 'n8n-nodes-base.code', typeVersion: 2, parameters: {} } as unknown as FixtureNode
    if (n.name === 'Nightly') return { ...n, parameters: { triggerTimes: { item: [{ mode: 'everyHour', minute: 10 }] } } } as unknown as FixtureNode
    if (n.name === 'Computed schedule') return { ...n, parameters: { rule: { interval: [{ field: 'hours', hoursInterval: 4 }] } } } as unknown as FixtureNode
    if (n.name === 'Every fifteen minutes') return { ...n, parameters: { rule: { interval: '={{ $json.rules }}' } } } as unknown as FixtureNode
    return n
  })
  return { ...triggers, nodes }
}

async function writeJson(dir: string, rel: string, value: unknown): Promise<void> {
  const abs = path.join(dir, rel)
  await fs.mkdir(path.dirname(abs), { recursive: true })
  await fs.writeFile(abs, JSON.stringify(value, null, 2))
}

describe('n8n trigger steps in the graph (ADR-293 decision 12)', () => {
  let dir: string
  let svc: string
  const rel = 'flows/triggers.json'

  beforeEach(async () => {
    resetGraph()
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-n8n-triggers-'))
    svc = path.basename(dir)
    await writeJson(dir, rel, triggers)
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  const stepId = (name: string): string => symbolId(svc, rel, stepQualname(name))
  const stepNode = (graph: ReturnType<typeof getGraph>, name: string): SymbolNode =>
    graph.getNodeAttributes(stepId(name)) as SymbolNode

  it('records each trigger kind on its step, and a schedule its rules', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)

    expect(stepNode(graph, 'Hook').trigger).toEqual({ kind: 'webhook' })
    expect(stepNode(graph, 'Every fifteen minutes').trigger).toEqual({
      kind: 'schedule',
      rules: [
        { field: 'minutes', interval: 15 },
        { field: 'cronExpression', expression: '0 30 8 * * 1-5' },
      ],
    })
    expect(stepNode(graph, 'Nightly').trigger).toEqual({
      kind: 'schedule',
      rules: [{ field: 'days', interval: 1, triggerAtHour: 2, triggerAtMinute: 0 }],
    })
    expect(stepNode(graph, 'Odd cron').trigger).toEqual({ kind: 'schedule', unknown: 'shape' })
    expect(stepNode(graph, 'Computed schedule').trigger).toEqual({ kind: 'schedule', unknown: 'expression' })
    expect(stepNode(graph, 'Old poll').trigger).toEqual({ kind: 'schedule', rules: [{ field: 'minutes', interval: 10 }] })
    expect(stepNode(graph, 'Run by hand').trigger).toEqual({ kind: 'manual' })
    expect(stepNode(graph, 'Chat').trigger).toEqual({ kind: 'chat' })
    expect(stepNode(graph, 'Sign-up form').trigger).toEqual({ kind: 'form' })
    expect(stepNode(graph, 'Older form').trigger).toEqual({ kind: 'form' })
    expect(stepNode(graph, 'On failure').trigger).toEqual({ kind: 'error' })
    expect(stepNode(graph, 'Called by parent').trigger).toEqual({ kind: 'sub-workflow' })
    expect(stepNode(graph, 'New mail').trigger).toEqual({ kind: 'app' })
    expect(stepNode(graph, 'Telegram in').trigger).toEqual({ kind: 'app' })
    // A trigger from another package, n8n's own instance trigger and an ordinary step record none.
    expect(stepNode(graph, 'Community in').trigger).toBeUndefined()
    expect('trigger' in stepNode(graph, 'Instance events')).toBe(false)
    expect('trigger' in stepNode(graph, 'Shape up')).toBe(false)
    // Every step still parses as a SymbolNode.
    for (const n of triggers.nodes) expect(SymbolNodeSchema.safeParse(stepNode(graph, n.name)).success, n.name).toBe(true)
  })

  it('keeps a disabled trigger marked, with its kind and rules', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const paused = stepNode(graph, 'Paused schedule')
    expect(paused.disabled).toBe(true)
    expect(paused.trigger).toEqual({ kind: 'schedule', rules: [{ field: 'days', interval: 1, triggerAtHour: 6, triggerAtMinute: 0 }] })
  })

  it('adds no edge into a trigger: only containment, and a webhook route as before', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    for (const n of triggers.nodes.filter((t) => t.name !== 'Shape up')) {
      const inbound = graph.inboundEdges(stepId(n.name)).map((e) => graph.getEdgeAttributes(e) as GraphEdge)
      const notContains = inbound.filter((e) => e.type !== EdgeType.CONTAINS)
      if (n.name === 'Hook') {
        // The webhook keeps its route (#2143), unchanged.
        expect(notContains.map((e) => e.source)).toEqual([routeId(svc, 'POST', '/webhook/orders/new')])
      } else {
        expect(notContains, n.name).toEqual([])
      }
    }
    // No vendor host is minted for an app trigger.
    expect(graph.filterNodes((id) => id.startsWith('frontier:'))).toEqual([])
  })

  it('stores no trigger parameter outside the allowlist', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const dump = JSON.stringify(graph.export())
    for (const secret of [
      SECRET_FORM_PATH,
      SECRET_FORM_TOP_PATH,
      SECRET_FORM_LABEL,
      'pc_live_51aa90ce',
      SECRET_FORM_OPTION,
      'Partner sign-up',
      SECRET_CHAT_GREETING,
      'ak_chat_3e7d1c',
      SECRET_CHAT_ORIGIN,
      SECRET_APP_QUERY,
      'payroll',
      'Payroll inbox',
      SECRET_APP_CHAT,
      SECRET_INPUT_EXAMPLE,
      SECRET_HIDDEN_FIELD,
      SECRET_CRON_TEXT,
      'hunter2',
      SECRET_EXPRESSION,
      'jsonExample',
      'initialMessages',
      'formFields',
    ]) {
      expect(dump, secret).not.toContain(secret)
    }
  })

  it('refreshes trigger fields when the export is edited and extracted again', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    expect(stepNode(graph, 'Run by hand').trigger).toEqual({ kind: 'manual' })

    await writeJson(dir, rel, editedTriggers())
    await extractFromDirectory(graph, dir)

    // A trigger turned into an ordinary step loses the field.
    const runByHand = stepNode(graph, 'Run by hand')
    expect(runByHand.stepType).toBe('n8n-nodes-base.code')
    expect('trigger' in runByHand).toBe(false)
    expect(stepNode(graph, 'Nightly').trigger).toEqual({ kind: 'schedule', rules: [{ field: 'hours', interval: 1, triggerAtMinute: 10 }] })
    // Rules replace an unknown, and an unknown replaces rules: nothing stale is left.
    expect(stepNode(graph, 'Computed schedule').trigger).toEqual({ kind: 'schedule', rules: [{ field: 'hours', interval: 4, triggerAtMinute: 0 }] })
    expect(stepNode(graph, 'Every fifteen minutes').trigger).toEqual({ kind: 'schedule', unknown: 'expression' })
    expect(stepNode(graph, 'Chat').trigger).toEqual({ kind: 'chat' })
  })

  it('refreshes trigger fields through a watch re-extract', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    await writeJson(dir, rel, editedTriggers())
    const phases = classifyChange(rel)
    expect(phases.has('n8n')).toBe(true)
    retireEdgesByFile(graph, rel)
    await runExtractPhases(graph, dir, phases)
    expect('trigger' in stepNode(graph, 'Run by hand')).toBe(false)
    expect(stepNode(graph, 'Nightly').trigger).toEqual({ kind: 'schedule', rules: [{ field: 'hours', interval: 1, triggerAtMinute: 10 }] })
  })

  it('is idempotent: a second pass leaves every trigger as it was', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const before = triggers.nodes.map((n) => JSON.stringify(stepNode(graph, n.name).trigger ?? null))
    await extractFromDirectory(graph, dir)
    expect(triggers.nodes.map((n) => JSON.stringify(stepNode(graph, n.name).trigger ?? null))).toEqual(before)
  })
})
