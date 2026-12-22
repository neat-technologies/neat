// Expo app store identifiers (static-extraction.md, neat#2243). Stamps `iosBundleId` and `androidPackage` on the
// ServiceNode of a service whose root holds an Expo config, so an App Store Connect or Google Play connection can
// land on the app's service. Exactly two fields are read: `expo.ios.bundleIdentifier` and `expo.android.package`
// (or `ios.bundleIdentifier` / `android.package` at the top of an app.config without the `expo` wrapper). Nothing
// else in the file is read or recorded. In app.config.js / .ts only a plain string literal counts: a value built
// at build time (an env var, a template, a call) is unknown, not guessed.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import type Parser from 'tree-sitter'
import type { ServiceNode } from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import { exists, type DiscoveredService } from '../shared.js'
import { recordExtractionError } from '../errors.js'
import { makeJsParser, parseSource } from '../imports.js'

export interface ExpoIds {
  iosBundleId?: string
  androidPackage?: string
}

// Reverse-DNS identifiers, as Apple and Google accept them.
const ID_SHAPE = /^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)+$/
const valid = (v: unknown): string | undefined => (typeof v === 'string' && ID_SHAPE.test(v) ? v : undefined)

/** The two identifiers from a parsed app.json / app.config.json, with or without the `expo` wrapper. */
export function idsFromJson(json: unknown): ExpoIds {
  if (!json || typeof json !== 'object') return {}
  const root = json as Record<string, unknown>
  const app = (root['expo'] && typeof root['expo'] === 'object' ? root['expo'] : root) as Record<string, unknown>
  const ios = (app['ios'] ?? {}) as Record<string, unknown>
  const android = (app['android'] ?? {}) as Record<string, unknown>
  const iosBundleId = valid(ios['bundleIdentifier'])
  const androidPackage = valid(android['package'])
  return { ...(iosBundleId ? { iosBundleId } : {}), ...(androidPackage ? { androidPackage } : {}) }
}

function keyText(node: Parser.SyntaxNode | null): string | null {
  if (!node) return null
  if (node.type === 'property_identifier' || node.type === 'identifier') return node.text
  if (node.type === 'string') return node.text.slice(1, -1)
  return null
}

/** A plain string literal's value; null for a template with substitutions, a call, a name or anything else. */
function literal(node: Parser.SyntaxNode | null): string | null {
  if (!node) return null
  if (node.type === 'string') return node.text.slice(1, -1)
  if (node.type === 'template_string' && !node.namedChildren.some((c) => c.type === 'template_substitution')) return node.text.slice(1, -1)
  return null
}

/**
 * A member expression as a dotted path, bracket access with a string literal read as a dot
 * (`config['ios']['bundleIdentifier']` is `config.ios.bundleIdentifier`). Empty for anything else.
 */
function memberPath(node: Parser.SyntaxNode | null): string {
  if (!node) return ''
  if (node.type === 'identifier' || node.type === 'this') return node.text
  if (node.type === 'member_expression') {
    const obj = memberPath(node.childForFieldName('object'))
    const prop = node.childForFieldName('property')?.text
    return obj && prop ? `${obj}.${prop}` : ''
  }
  if (node.type === 'subscript_expression') {
    const obj = memberPath(node.childForFieldName('object'))
    const index = literal(node.childForFieldName('index'))
    return obj && index ? `${obj}.${index}` : ''
  }
  return ''
}

/** What an app.config source file says about one identifier: a literal, something built at build time, or nothing. */
export type SourceValue = { kind: 'literal'; value: string } | { kind: 'unknown' } | { kind: 'absent' }

/** The two identifiers from app.config.js / .ts, when each is one plain literal under `ios` / `android`. */
export function idsFromSource(source: string): ExpoIds {
  const read = readSource(source)
  return {
    ...(read.ios.kind === 'literal' ? { iosBundleId: read.ios.value } : {}),
    ...(read.android.kind === 'literal' ? { androidPackage: read.android.value } : {}),
  }
}

/** Per identifier, whether the source assigns it, and to what. */
export function readSource(source: string): { ios: SourceValue; android: SourceValue } {
  const tree = parseSource(makeJsParser(), source)
  const found: Record<'ios' | 'android', Set<string | null>> = { ios: new Set(), android: new Set() }
  const FIELD = { ios: 'bundleIdentifier', android: 'package' } as const
  // An `ios` / `android` value that is an object literal: its field, when it names one, is that literal's; one
  // that isn't an object literal (a name, a call) is built elsewhere, so the field is unknown.
  const platformValue = (platform: 'ios' | 'android', value: Parser.SyntaxNode | null): void => {
    if (!value) return
    if (value.type !== 'object') {
      found[platform].add(null)
      return
    }
    for (const pair of value.namedChildren) {
      if (pair.type === 'pair' && keyText(pair.childForFieldName('key')) === FIELD[platform]) found[platform].add(literal(pair.childForFieldName('value')))
    }
  }
  const visit = (node: Parser.SyntaxNode): void => {
    if (node.type === 'pair') {
      const key = keyText(node.childForFieldName('key'))
      if (key === 'ios' || key === 'android') platformValue(key, node.childForFieldName('value'))
    } else if (node.type === 'assignment_expression' || node.type === 'augmented_assignment_expression') {
      // `config.ios.bundleIdentifier = …` (or `??=`, `||=`) sets the field; `config.ios = …` the whole platform block.
      const path = memberPath(node.childForFieldName('left'))
      const right = node.childForFieldName('right')
      for (const platform of ['ios', 'android'] as const) {
        if (path.endsWith(`.${platform}.${FIELD[platform]}`)) found[platform].add(literal(right))
        else if (path.endsWith(`.${platform}`)) platformValue(platform, right)
      }
    } else if (node.type === 'call_expression' && node.childForFieldName('function')?.text.replace(/\s+/g, '') === 'Object.assign') {
      // `Object.assign(config.ios, { … })` merges its later arguments into the platform block it names.
      const args = node.childForFieldName('arguments')?.namedChildren ?? []
      const target = memberPath(args[0] ?? null)
      for (const platform of ['ios', 'android'] as const) {
        if (target.endsWith(`.${platform}`)) for (const arg of args.slice(1)) platformValue(platform, arg)
      }
    }
    for (const c of node.namedChildren) visit(c)
  }
  visit(tree.rootNode)
  // One literal and nothing else: a second value, or any non-literal, makes it unknown.
  const one = (s: Set<string | null>): SourceValue => {
    if (s.size === 0) return { kind: 'absent' }
    const v = s.size === 1 ? valid([...s][0]) : undefined
    return v ? { kind: 'literal', value: v } : { kind: 'unknown' }
  }
  return { ios: one(found.ios), android: one(found.android) }
}

const JSON_FILES = ['app.json', 'app.config.json']
const SOURCE_FILES = ['app.config.ts', 'app.config.js', 'app.config.mjs', 'app.config.cjs']

/**
 * The service root's Expo identifiers, resolved the way Expo resolves its config: app.json / app.config.json is the
 * base, and an app.config source file, when present, is handed that base and its result wins. So a key the source
 * assigns is the source's: its literal, or unknown when it is built at build time. Only a key the source doesn't
 * mention keeps the JSON's value.
 */
export async function readExpoIds(dir: string): Promise<ExpoIds> {
  let base: ExpoIds = {}
  for (const name of JSON_FILES) {
    const abs = path.join(dir, name)
    if (!(await exists(abs))) continue
    base = idsFromJson(JSON.parse(await fs.readFile(abs, 'utf8')))
    break
  }
  for (const name of SOURCE_FILES) {
    const abs = path.join(dir, name)
    if (!(await exists(abs))) continue
    const src = readSource(await fs.readFile(abs, 'utf8'))
    const pick = (v: SourceValue, fallback: string | undefined): string | undefined => (v.kind === 'literal' ? v.value : v.kind === 'unknown' ? undefined : fallback)
    const iosBundleId = pick(src.ios, base.iosBundleId)
    const androidPackage = pick(src.android, base.androidPackage)
    return { ...(iosBundleId ? { iosBundleId } : {}), ...(androidPackage ? { androidPackage } : {}) }
  }
  return base
}

export async function addExpoAppIds(graph: NeatGraph, services: DiscoveredService[], scanPath: string): Promise<{ nodesAdded: number; edgesAdded: number }> {
  for (const service of services) {
    let ids: ExpoIds
    try {
      ids = await readExpoIds(service.dir)
    } catch (err) {
      recordExtractionError('infra expo', path.relative(scanPath, service.dir), err)
      continue
    }
    if (!graph.hasNode(service.node.id)) continue
    const node = graph.getNodeAttributes(service.node.id) as ServiceNode
    if (node.iosBundleId === ids.iosBundleId && node.androidPackage === ids.androidPackage) continue
    // A read that no longer finds an identifier clears the one stamped before.
    const { iosBundleId: _i, androidPackage: _a, ...rest } = node
    graph.replaceNodeAttributes(service.node.id, { ...rest, ...ids } as ServiceNode)
  }
  return { nodesAdded: 0, edgesAdded: 0 }
}
